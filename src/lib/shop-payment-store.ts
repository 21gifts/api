/**
 * Persistence for shop payments (`docs/shop-stablecoin-payment.md`, Rows).
 *
 * Seven tables: `shop_payment`, `shop_quote`, `shop_offer`, `shop_proof`,
 * `shop_proof_lookup`, `shop_spark_proof`, and `shop_second_receipt`
 * (`docs/schema/shop_payment.sql`). Every read and write
 * runs inside {@link ShopPaymentStore.transaction}; the domain logic in
 * `shop-payment.ts` uses the row operations of {@link ShopTx} only, so one
 * rule set serves the in-memory boot and Postgres. Charge rows
 * (`pos_charge`, `pos_charge_invoice`) are reached through the same
 * transaction, because a till change and the shop payment it ends commit
 * together under the account row lock.
 */

import type { MergeDb, MergeTx } from '@/lib/account-merge';
import { isUniqueViolation, type SqlClient } from '@/lib/auth/sql';
import type { PosCharge } from '@/lib/pos-charge';
import {
  PAYMENT_HASH_CLAIM_SQL,
  PAYMENT_HASH_LOCK_NAMESPACE,
  PaymentHashClaims,
  paymentHashLockKey,
} from '@/lib/payment-hash-claim';
import { InMemoryPosStore, PostgresPosStore, type PosStore } from '@/lib/pos-store';
import { postgresTextArrayLiteral } from '@/lib/postgres-text-array';
import { SHOP_CHANGE_CHANNEL, ShopSignal } from '@/lib/shop-signal';
import {
  InMemorySparkTransferClaims,
  PostgresSparkTransferClaims,
  type SparkTransferClaims,
} from '@/lib/spark-transfer-claim';
import { UUID_PATTERN } from '@/lib/uuid';

/** `shop_payment.status`. */
export type ShopPaymentStatus = 'open' | 'accepted' | 'paid' | 'ended';

/** `shop_payment.end_reason`. */
export type ShopEndReason =
  | 'window'
  | 'superseded'
  | 'replaced'
  | 'cancelled'
  | 'charge_paid'
  | 'orchestra_refunded'
  | 'orchestra_failed'
  | 'proof_refused'
  | 'expired_unpaid';

/** `shop_offer.asset`. */
export type ShopAsset = 'USDT' | 'USDC';

/** `shop_proof.source`. */
export type ShopProofSource = 'tx' | 'hex' | 'detected';

/** `shop_proof.result`; `null` is unresolved or held. */
export type ShopProofResult =
  'accepted' | 'superseded' | 'late' | 'refunded' | 'failed' | 'refused' | 'stuck';

/** `shop_proof.refusal`. */
export type ShopProofRefusal = 'mismatch' | 'expired_order' | 'hex_rejected' | 'tx_used';

/** One row of `shop_payment`. Amount columns are whole numbers. */
export interface ShopPayment {
  /** UUID; `quote.payment`. */
  id: string;
  /** Owner account id. */
  accountId: string;
  /** Fixed sat amount (at least 1). */
  amountSats: number;
  /** The till charge that fixed the sats, or `null` for a payer-opened payment. */
  posChargeId: string | null;
  /** The one BOLT11 of this payment. */
  bolt11: string;
  /** Its payment hash, 64 lowercase hex. */
  paymentHash: string;
  /** When the BOLT11 stops being payable. */
  bolt11ExpiresAt: Date;
  /** `open`, `accepted`, `paid`, or `ended`. */
  status: ShopPaymentStatus;
  /** Set exactly while `status` is `ended`. */
  endReason: ShopEndReason | null;
  /** End of the window during which the payment may pin the sticker. */
  windowEndsAt: Date;
  /** Quote replacements so far (0 to 4). */
  replacements: number;
  /** Next settlement read, or `null` once paid or closed. */
  nextSettleAt: Date | null;
  /** Next history read, or `null` when the order watch is off. */
  nextHistoryAt: Date | null;
  /** Offset of the next history page. */
  historyOffset: number;
  /**
   * When the payment's successor wait ends, or `null`; set by the
   * order-status duty for a replaced order.
   */
  successorWaitUntil: Date | null;
  /** Creation instant. */
  createdAt: Date;
  /** When the payment last became `accepted`, or `null`. */
  acceptedAt: Date | null;
  /** Set exactly while `status` is `paid`. */
  paidAt: Date | null;
  /** Set exactly while `status` is `ended`. */
  endedAt: Date | null;
  /** When the final settlement read found the BOLT11 unpaid (only on `ended`). */
  closedAt: Date | null;
  /**
   * The LNURL server's `metadata` string the BOLT11 was minted for, or `null`
   * for a payment opened before the column existed.
   */
  metadata: string | null;
  /** The shop's Spark identity key when the BOLT11 was minted, or `null` as above. */
  walletPubkey: string | null;
  /**
   * Random secret that signs the payment's OpenCryptoPay v2 scan quotes (they
   * expire at {@link ShopPayment.windowEndsAt}), or `null` until the first v2
   * scan of a payment that was opened without one. No answer contains it.
   */
  v2QuoteKey: string | null;
  /** How a `paid` payment was paid, or `null` (not paid, or paid before the column existed). */
  paidBy: ShopPaidBy | null;
}

/** `shop_payment.paid_by` and `shop_second_receipt.kind`. */
export type ShopPaidBy = 'lightning' | 'spark';

/**
 * Transaction details issued to an OpenCryptoPay v2 callback: a `shop_quote`
 * row with `version` 2. An EVM row owns one `shop_offer`.
 */
export interface ShopDetails {
  /** UUID; `quote` of the details. */
  id: string;
  /** Owning payment. */
  paymentId: string;
  /**
   * The scan the details belong to: the second part of its `quote.id`, or
   * the payment's id for the simplified flow.
   */
  scanId: string;
  /** Method name as the registry writes it. */
  method: string;
  /** Asset name. */
  asset: string;
  /** `expiryDate`. */
  expiresAt: Date;
  /** Issue instant. */
  createdAt: Date;
  /** When the details were used up (rejected proof) or replaced after their expiry, or `null`. */
  closedAt: Date | null;
  /**
   * The client they were issued to, as a keyed hash of its rate limit key, or
   * `null` for a row an earlier version stored.
   */
  clientRef: string | null;
}

/** `shop_spark_proof.status`. */
export type ShopSparkProofStatus = 'reported' | 'settling' | 'accepted' | 'rejected';

/**
 * `shop_spark_proof.reason` of a rejected row. `double` is a valid transfer
 * that arrived after another payment had paid the shop: the sats are a
 * second receipt, and the transfer ID stays taken.
 */
export type ShopSparkRejection = 'returned' | 'mismatch' | 'amount' | 'time' | 'used' | 'double';

/** One row of `shop_spark_proof`: one Spark transfer ID reported for one details quote. */
export interface ShopSparkProof {
  /** UUID. */
  id: string;
  /** The details' payment. */
  paymentId: string;
  /** The details the wallet named. */
  quoteId: string;
  /** Spark transfer ID, lowercase. */
  transferId: string;
  /** `reported` (not seen yet), `settling` (seen, not final), `accepted`, or `rejected`. */
  status: ShopSparkProofStatus;
  /** Why it was rejected, or `null`. */
  reason: ShopSparkRejection | null;
  /** Next safety-net read, or `null` once decided. */
  nextTryAt: Date | null;
  /** End of the proof window (`expiryDate` plus 15 minutes). */
  giveUpAt: Date;
  /** When it was accepted or rejected, or `null`. */
  resolvedAt: Date | null;
  /** Creation instant. */
  createdAt: Date;
  /**
   * The client that reported it, as a keyed hash of its rate limit key, or
   * `null` for a row an earlier version stored.
   */
  clientRef: string | null;
  /**
   * When the operator may end a `settling` transfer, as the transfer itself
   * says, or `null` when it names no such time.
   */
  transferExpiresAt: Date | null;
}

/** One row of `shop_second_receipt`: sats that reached the shop for a payment that did not need them. */
export interface ShopSecondReceipt {
  /** UUID. */
  id: string;
  /** The payment. */
  paymentId: string;
  /** `lightning` (its BOLT11) or `spark` (a transfer). */
  kind: ShopPaidBy;
  /** Payment hash or Spark transfer ID. */
  ref: string;
  /** Received sats. */
  amountSats: number;
  /** When the api recorded it. */
  createdAt: Date;
}

/** One `transferAmounts` entry as served on the pay request. */
export interface ShopTransferAmount {
  /** OpenCryptoPay method name, exactly as in the method table (or `Lightning`). */
  method: string;
  /** Recommended gas price in wei; 0 for Lightning. */
  minFee: number;
  /** Offered assets with their decimal amount strings. */
  assets: { asset: string; amount: string }[];
  /** Always `true` on a stored quote. */
  available: boolean;
}

/** One row of `shop_quote`. */
export interface ShopQuote {
  /** UUID; `quote.id`. */
  id: string;
  /** Owning payment. */
  paymentId: string;
  /** `quote.expiration`. */
  expiresAt: Date;
  /** The exact array this quote served. */
  transferAmounts: ShopTransferAmount[];
  /** Creation instant; the newest quote of a payment is its current quote. */
  createdAt: Date;
}

/** One row of `shop_offer`: one committed Orchestra quote for one method and asset. */
export interface ShopOffer {
  /** UUID. */
  id: string;
  /** Owning quote. */
  quoteId: string;
  /** OpenCryptoPay method name from the method table. */
  method: string;
  /** EVM chain id of the method. */
  chainId: number;
  /** `USDT` or `USDC`. */
  asset: ShopAsset;
  /** Token contract, lowercase `0x` + 40 hex. */
  tokenAddress: string;
  /** Orchestra deposit address, lowercase `0x` + 40 hex. Unique across offers. */
  depositAddress: string;
  /** Orchestra `amountIn`, base units, decimal string. */
  amountIn: string;
  /** Orchestra `requiredAmountIn`, or `null` when absent. */
  requiredAmountIn: string | null;
  /** Orchestra `maxAcceptedAmountIn`, or `null` when absent. */
  maxAcceptedAmountIn: string | null;
  /** Token decimals from the method table. */
  decimals: number;
  /** Recommended gas price in wei at quote creation, decimal string. */
  minFee: string;
  /** Orchestra `quoteId`. */
  providerRef: string;
  /** Idempotency key of the quote call. */
  idempotencyKey: string;
  /** Orchestra `expiresAt`. */
  expiresAt: Date;
  /** First detail response for this offer, or `null`. */
  detailIssuedAt: Date | null;
  /** Creation instant. */
  createdAt: Date;
}

/** One row of `shop_proof`: one deposit to an offer's deposit address. */
export interface ShopProof {
  /** UUID. */
  id: string;
  /** The offer whose deposit address received the transfer. */
  offerId: string;
  /** The offer's payment. */
  paymentId: string;
  /** `tx`, `hex`, or `detected`. */
  source: ShopProofSource;
  /** EVM chain id. */
  chainId: number;
  /** Transaction hash, lowercase `0x` + 64 hex. */
  txHash: string;
  /** Index of the transfer log, or `null` until a receipt fills it in. */
  logIndex: number | null;
  /** ERC-4337 user-operation hash the wallet sent, or `null`. */
  userOpHash: string | null;
  /** Signed raw transaction without `0x` (only `hex`). */
  rawHex: string | null;
  /** Transferred value of the log, base units, or `null` while unknown. */
  transferAmount: string | null;
  /** Idempotency key of the current submit attempt. */
  idempotencyKey: string;
  /** Result; `null` is unresolved or held. */
  result: ShopProofResult | null;
  /** Orchestra `orderId`, or `null`. */
  providerOrder: string | null;
  /**
   * The successor order (`supersededByOperationId`) of this proof's replaced
   * order, or `null`; set by the order-status duty.
   */
  supersededByOrder: string | null;
  /** Last known `order.status`, or `null`. */
  orderStatus: string | null;
  /** When the order was first found. */
  orderFoundAt: Date | null;
  /** Why a `refused` proof was refused. */
  refusal: ShopProofRefusal | null;
  /** Set when a submit answered `409 quote_expired`. */
  submitStopped: boolean;
  /** When a `hex` transaction was first sent. */
  sentAt: Date | null;
  /** Last submit attempt. */
  lastSubmitAt: Date | null;
  /** An unresolved proof becomes `stuck` after this instant. */
  giveUpAt: Date;
  /** Next watcher submit, or `null`. */
  nextSubmitAt: Date | null;
  /** Next watcher receipt read or resend, or `null`. */
  nextReceiptAt: Date | null;
  /** Next watcher order-status read, or `null`. */
  nextStatusAt: Date | null;
  /** Watcher attempts on the current duty. */
  tries: number;
  /** When `result` last became non-null. */
  resolvedAt: Date | null;
  /** Creation instant. */
  createdAt: Date;
}

/** One row of `shop_proof_lookup`: a `tx` hash whose receipt was not found yet. */
export interface ShopProofLookup {
  /** UUID. */
  id: string;
  /** Quote the wallet named. */
  quoteId: string;
  /** Method the wallet named. */
  method: string;
  /** Asset the wallet named, or `null`. */
  asset: string | null;
  /** EVM chain id of the method. */
  chainId: number;
  /** Normalised hash the wallet sent. */
  hash: string;
  /** Next lookup. */
  nextTryAt: Date;
  /** Lookups so far. */
  tries: number;
  /** When the lookup ended, or `null`. */
  doneAt: Date | null;
  /** Creation instant. */
  createdAt: Date;
  /**
   * When the signed bytes of this transaction (`hex`) first arrived, in time
   * for the details; `null` when only its hash was reported.
   */
  hexReceivedAt: Date | null;
}

/** Conditions of a conditional payment update; every set condition must hold. */
export interface ShopPaymentWhere {
  /** `status` is one of these. */
  statuses?: readonly ShopPaymentStatus[];
  /** `replacements` equals this value. */
  replacements?: number;
  /** `window_ends_at` is after this instant. */
  windowEndsAfter?: Date;
  /** `closed_at` is null. */
  notClosed?: boolean;
}

/** Columns a payment update may change. */
export type ShopPaymentPatch = Partial<
  Pick<
    ShopPayment,
    | 'status'
    | 'endReason'
    | 'replacements'
    | 'nextSettleAt'
    | 'nextHistoryAt'
    | 'historyOffset'
    | 'successorWaitUntil'
    | 'acceptedAt'
    | 'paidAt'
    | 'endedAt'
    | 'closedAt'
    | 'v2QuoteKey'
    | 'paidBy'
  >
>;

/** Columns a Spark proof update may change. */
export type ShopSparkProofPatch = Partial<
  Pick<ShopSparkProof, 'status' | 'reason' | 'nextTryAt' | 'resolvedAt' | 'transferExpiresAt'>
>;

/** Conditions of a conditional proof update. */
export interface ShopProofWhere {
  /** `result` is one of these (`null` included when listed). */
  results?: readonly (ShopProofResult | null)[];
  /** `last_submit_at` is null or at or before this instant (submit slot claim). */
  lastSubmitAtOrBefore?: Date;
}

/** Columns a proof update may change. */
export type ShopProofPatch = Partial<
  Omit<ShopProof, 'id' | 'paymentId' | 'source' | 'chainId' | 'createdAt' | 'rawHex'>
>;

/** Columns a lookup update may change. */
export type ShopProofLookupPatch = Partial<
  Pick<ShopProofLookup, 'nextTryAt' | 'tries' | 'doneAt' | 'hexReceivedAt'>
>;

/** Selector for {@link ShopTx.findProofs}. */
export type ShopProofSelector =
  | { chainId: number; txHash: string }
  | { chainId: number; userOpHash: string }
  | { providerOrder: string };

/** Watcher scans over payments (oldest next-try first). */
export type ShopPaymentDuty = 'settle' | 'history';

/** Watcher scans over proofs (oldest next-try first). */
export type ShopProofDuty = 'receipt' | 'submit' | 'status' | 'stuck';

/**
 * Row operations inside one database transaction. Every write is one
 * conditional statement; a method that reports `false`, `null`, or
 * `'conflict'` changed nothing. Lock methods take `SELECT … FOR UPDATE`
 * locks that hold until the transaction ends (the in-memory store
 * serialises whole transactions instead).
 */
export interface ShopTx {
  /**
   * Take the payment hash claim (`SELECT pg_advisory_xact_lock($1, $2)`,
   * `docs/shop-stablecoin-payment.md`, Payment hash claim) until the
   * transaction ends. The first statement of a transaction that may write a
   * payment hash. A no-op in memory, where the shared in-process map is the
   * claim.
   */
  claimPaymentHash(paymentHash: string): Promise<void>;
  /** Lock the account row (`SELECT … FROM account WHERE id = $1 FOR UPDATE`). */
  lockAccount(accountId: string): Promise<void>;
  /** Lock and read one charge, or `null` when it does not exist. */
  lockCharge(chargeId: string): Promise<PosCharge | null>;
  /**
   * Read one charge without a lock (to learn the account to lock first), or
   * `null` when it does not exist.
   */
  getCharge(chargeId: string): Promise<PosCharge | null>;
  /**
   * Charges with a Spark invoice that expire after `sinceMs` and whose payment
   * a Spark proof paid, while its settlement reads still run.
   *
   * @returns The charges, oldest first.
   */
  chargesPaidBySpark(sinceMs: number): Promise<PosCharge[]>;
  /** Lock and read one payment, or `null`. */
  lockPayment(paymentId: string): Promise<ShopPayment | null>;
  /**
   * Lock and read every proof row of a payment with one
   * `SELECT … FOR UPDATE` ordered by id (after the payment row lock).
   *
   * @returns The proofs, by `id`.
   */
  lockProofs(paymentId: string): Promise<ShopProof[]>;
  /**
   * Lock and read every proof row of several payments with one
   * `SELECT … FOR UPDATE` ordered by id (after the payment row locks).
   *
   * @returns The proofs, by `id`.
   */
  lockProofsOf(paymentIds: readonly string[]): Promise<ShopProof[]>;
  /** Lock and read one quote, or `null`. */
  lockQuote(quoteId: string): Promise<ShopQuote | null>;

  /**
   * Expire due pending charges of the account, then return the newest
   * unexpired pending charge, or `null` (as `PosStore.currentPending`).
   */
  pendingCharge(accountId: string, nowMs: number): Promise<PosCharge | null>;
  /**
   * Insert a charge (as `PosStore.create`).
   *
   * @returns `false` when an unexpired pending charge already exists.
   */
  insertCharge(row: PosCharge): Promise<boolean>;
  /** Cancel the account's pending charges (as `PosStore.cancelPending`). */
  cancelPendingCharge(accountId: string, nowMs: number): Promise<PosCharge | null>;
  /** Mark a pending or expired charge paid once (as `PosStore.markPaid`). */
  markChargePaid(chargeId: string, paidAtMs: number): Promise<PosCharge | null>;
  /** The charge id a payment hash is recorded against, or `null`. */
  chargeIdForInvoice(paymentHash: string): Promise<string | null>;
  /** Delete the `pos_charge_invoice` row of a payment hash, if any. */
  deleteChargeInvoice(paymentHash: string): Promise<void>;

  /** One payment by id, or `null`. */
  getPayment(id: string): Promise<ShopPayment | null>;
  /** The account's `open` payment, or `null`. */
  openPayment(accountId: string): Promise<ShopPayment | null>;
  /** The payment of a charge, or `null`. */
  paymentForCharge(chargeId: string): Promise<ShopPayment | null>;
  /** The payment holding a payment hash, or `null`. */
  paymentForHash(paymentHash: string): Promise<ShopPayment | null>;
  /**
   * Insert a payment.
   *
   * @returns `false` on any unique conflict (open payment of the account,
   *   `pos_charge_id`, or `payment_hash`); nothing is written then.
   */
  insertPayment(row: ShopPayment): Promise<boolean>;
  /**
   * Conditional update of one payment.
   *
   * @returns The updated row, or `null` when no row matched.
   */
  updatePayment(
    id: string,
    where: ShopPaymentWhere,
    patch: ShopPaymentPatch,
  ): Promise<ShopPayment | null>;
  /**
   * End every `open` payment whose window has passed, with `end_reason`
   * `window`, `ended_at` = `nowMs`.
   *
   * @returns The ended rows.
   */
  endLapsedWindows(nowMs: number): Promise<ShopPayment[]>;
  /**
   * Payments due for a watcher duty at `nowMs`, at most `limit`. For the
   * settlement duty, `nextReads` is the watcher's in-memory schedule (payment
   * id to the time of its next read): a payment scheduled after `nowMs` is left
   * out, and among the due ones the scheduled time replaces `next_settle_at` in
   * the order (a payment not read yet keeps its `next_settle_at`), so the
   * payments take turns.
   */
  duePayments(
    duty: ShopPaymentDuty,
    nowMs: number,
    limit: number,
    nextReads?: ReadonlyMap<string, number>,
  ): Promise<ShopPayment[]>;
  /** Payments of an account that are neither `paid` nor closed. */
  unsettledPayments(accountId: string): Promise<ShopPayment[]>;

  /** Insert a quote. */
  insertQuote(row: ShopQuote): Promise<void>;
  /**
   * Set a quote's `expires_at` and `transfer_amounts` in the transaction that
   * inserted it, once its offers are known (a deposit-address conflict drops
   * an offer, so the served array is final only after the offer insert).
   */
  updateQuote(
    id: string,
    patch: Pick<ShopQuote, 'expiresAt' | 'transferAmounts'>,
  ): Promise<ShopQuote | null>;
  /** One quote, or `null`. */
  getQuote(id: string): Promise<ShopQuote | null>;
  /** v1 quotes of a payment, oldest first; v2 details are never among them. */
  quotesOf(paymentId: string): Promise<ShopQuote[]>;

  /**
   * Insert offers with `ON CONFLICT (deposit_address) DO NOTHING`.
   *
   * @returns The offers that were inserted, in input order.
   */
  insertOffers(rows: readonly ShopOffer[]): Promise<ShopOffer[]>;
  /** One offer, or `null`. */
  getOffer(id: string): Promise<ShopOffer | null>;
  /** Offers of a quote, in insertion order. */
  offersOf(quoteId: string): Promise<ShopOffer[]>;
  /**
   * Set `detail_issued_at` when it is still null.
   *
   * @returns `true` when this call set it.
   */
  markDetailIssued(offerId: string, atMs: number): Promise<boolean>;

  /**
   * Insert a proof.
   *
   * @returns `false` on a unique conflict; nothing is written then.
   */
  insertProof(row: ShopProof): Promise<boolean>;
  /** One proof, or `null`. */
  getProof(id: string): Promise<ShopProof | null>;
  /** Proofs of a payment, oldest first. */
  proofsOf(paymentId: string): Promise<ShopProof[]>;
  /** Proofs matching a selector, oldest first. */
  findProofs(selector: ShopProofSelector): Promise<ShopProof[]>;
  /**
   * Conditional update of one proof.
   *
   * @returns The updated row; `null` when the conditions did not hold;
   *   `'conflict'` when the change hit a unique index (nothing changed).
   */
  updateProof(
    id: string,
    where: ShopProofWhere,
    patch: ShopProofPatch,
  ): Promise<ShopProof | null | 'conflict'>;
  /** Delete one proof. */
  deleteProof(id: string): Promise<void>;
  /** Proofs due for a watcher duty at `nowMs`, at most `limit`. */
  dueProofs(duty: ShopProofDuty, nowMs: number, limit: number): Promise<ShopProof[]>;

  /**
   * Every lookup row of a quote, done or not: the count the cap of 4 lookup
   * rows per quote is checked against.
   */
  countLookups(quoteId: string): Promise<number>;
  /**
   * Insert a lookup row.
   *
   * @returns `false` on a unique conflict on `(chain_id, hash, quote_id)`.
   */
  insertLookup(row: ShopProofLookup): Promise<boolean>;
  /** The lookup row of a hash and quote, or `null`. */
  findLookup(chainId: number, hash: string, quoteId: string): Promise<ShopProofLookup | null>;
  /** Update one lookup row. */
  updateLookup(id: string, patch: ShopProofLookupPatch): Promise<ShopProofLookup | null>;
  /** Lookup rows due at `nowMs`, at most `limit`. */
  dueLookups(nowMs: number, limit: number): Promise<ShopProofLookup[]>;

  /**
   * Insert v2 transaction details.
   *
   * @returns `false` when the scan already has details for the method and
   *   asset that are not closed; nothing is written then.
   */
  insertDetails(row: ShopDetails): Promise<boolean>;
  /** One details row, or `null` (also for a v1 quote). */
  getDetails(id: string): Promise<ShopDetails | null>;
  /** Every details row of a payment, closed ones included, oldest first. */
  detailsOf(paymentId: string): Promise<ShopDetails[]>;
  /** Close details that are still open. */
  closeDetails(id: string, atMs: number): Promise<void>;

  /**
   * Insert a Spark proof.
   *
   * @returns `false` when the details already have a row for the transfer ID.
   */
  insertSparkProof(row: ShopSparkProof): Promise<boolean>;
  /** Spark proofs of a payment, oldest first. */
  sparkProofsOf(paymentId: string): Promise<ShopSparkProof[]>;
  /** Spark proofs of a transfer ID over every payment, oldest first. */
  sparkProofsFor(transferId: string): Promise<ShopSparkProof[]>;
  /**
   * Update one Spark proof. A decided one raises the signal of its payment.
   *
   * @returns The updated row, `null` when it does not exist, or `'conflict'`
   *   when another row already holds the transfer ID as `settling`,
   *   `accepted`, or `double` (nothing changed).
   */
  updateSparkProof(
    id: string,
    patch: ShopSparkProofPatch,
  ): Promise<ShopSparkProof | null | 'conflict'>;
  /** Undecided Spark proofs whose next read is due at `nowMs`, at most `limit`. */
  dueSparkProofs(nowMs: number, limit: number): Promise<ShopSparkProof[]>;

  /**
   * Record a second receipt once.
   *
   * @returns `false` when the payment already has it.
   */
  insertSecondReceipt(row: ShopSecondReceipt): Promise<boolean>;
  /** Second receipts of a payment, oldest first. */
  secondReceiptsOf(paymentId: string): Promise<ShopSecondReceipt[]>;

  /**
   * The claims on Spark transfers, in this transaction. Take a claim after
   * every row lock, right before the sats are credited.
   */
  readonly sparkClaims: SparkTransferClaims;
}

/** Persistence port for shop payments. */
export interface ShopPaymentStore {
  /**
   * Raised after the commit of every transaction that opened or changed a
   * payment, with the payment's id and its account's id, or that decided a
   * Spark proof, issued an offer, or stored or moved on an EVM proof, with
   * the payment's id.
   */
  readonly signal: ShopSignal;
  /**
   * Run `run` in one transaction. A rejection rolls back every shop-table
   * write. Charge rows on an in-memory point-of-sale store are not undone.
   *
   * @param run - Callback receiving the transaction.
   * @returns The callback result.
   */
  transaction<T>(run: (tx: ShopTx) => Promise<T>): Promise<T>;
}

/**
 * Idempotent DDL for the shop payment tables, in order (matches
 * `docs/schema/shop_payment.sql` and the Rows section of
 * `docs/shop-stablecoin-payment.md`). Needs `account` and `pos_charge`.
 */
export const SHOP_PAYMENT_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS shop_payment (
  id                 uuid PRIMARY KEY,
  account_id         uuid NOT NULL REFERENCES account (id),
  amount_sats        bigint NOT NULL CHECK (amount_sats > 0),
  pos_charge_id      uuid UNIQUE REFERENCES pos_charge (id) ON DELETE SET NULL,
  bolt11             text NOT NULL,
  payment_hash       text NOT NULL UNIQUE,
  bolt11_expires_at  timestamptz NOT NULL,
  status             text NOT NULL CHECK (status IN ('open', 'accepted', 'paid', 'ended')),
  end_reason         text CHECK (end_reason IN ('window', 'superseded', 'replaced', 'cancelled',
                       'charge_paid', 'orchestra_refunded', 'orchestra_failed', 'proof_refused',
                       'expired_unpaid')),
  window_ends_at     timestamptz NOT NULL,
  replacements       integer NOT NULL DEFAULT 0 CHECK (replacements BETWEEN 0 AND 4),
  next_settle_at     timestamptz,
  next_history_at    timestamptz,
  history_offset     integer NOT NULL DEFAULT 0,
  successor_wait_until timestamptz,
  created_at         timestamptz NOT NULL,
  accepted_at        timestamptz,
  paid_at            timestamptz,
  ended_at           timestamptz,
  closed_at          timestamptz,
  CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  CHECK (status <> 'accepted' OR accepted_at IS NOT NULL),
  CHECK (closed_at IS NULL OR status = 'ended')
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_payment_account_open_idx
  ON shop_payment (account_id) WHERE status = 'open'`,
  `CREATE INDEX IF NOT EXISTS shop_payment_history_idx
  ON shop_payment (next_history_at) WHERE next_history_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS shop_payment_settle_idx
  ON shop_payment (next_settle_at) WHERE status <> 'paid' AND closed_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS shop_quote (
  id                uuid PRIMARY KEY,
  payment_id        uuid NOT NULL REFERENCES shop_payment (id),
  expires_at        timestamptz NOT NULL,
  transfer_amounts  jsonb NOT NULL,
  created_at        timestamptz NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS shop_quote_payment_idx ON shop_quote (payment_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS shop_offer (
  id                uuid PRIMARY KEY,
  quote_id          uuid NOT NULL REFERENCES shop_quote (id),
  method            text NOT NULL,
  chain_id          integer NOT NULL,
  asset             text NOT NULL CHECK (asset IN ('USDT', 'USDC')),
  token_address     text NOT NULL,
  deposit_address   text NOT NULL,
  amount_in         numeric(78, 0) NOT NULL CHECK (amount_in > 0),
  required_amount_in     numeric(78, 0),
  max_accepted_amount_in numeric(78, 0),
  decimals          smallint NOT NULL,
  min_fee           numeric(78, 0) NOT NULL,
  provider_ref      text NOT NULL,
  idempotency_key   text NOT NULL,
  expires_at        timestamptz NOT NULL,
  detail_issued_at  timestamptz,
  created_at        timestamptz NOT NULL,
  UNIQUE (quote_id, method, asset)
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_offer_deposit_idx ON shop_offer (deposit_address)`,
  `CREATE TABLE IF NOT EXISTS shop_proof (
  id                 uuid PRIMARY KEY,
  offer_id           uuid NOT NULL REFERENCES shop_offer (id),
  payment_id         uuid NOT NULL REFERENCES shop_payment (id),
  source             text NOT NULL CHECK (source IN ('tx', 'hex', 'detected')),
  chain_id           integer NOT NULL,
  tx_hash            text NOT NULL,
  log_index          integer,
  user_op_hash       text,
  raw_hex            text,
  transfer_amount    numeric(78, 0),
  idempotency_key    text NOT NULL,
  result             text CHECK (result IN ('accepted', 'superseded', 'late', 'refunded', 'failed',
                       'refused', 'stuck')),
  provider_order     text,
  superseded_by_order text,
  order_status       text,
  order_found_at     timestamptz,
  refusal            text CHECK (refusal IN ('mismatch', 'expired_order', 'hex_rejected', 'tx_used')),
  submit_stopped     boolean NOT NULL DEFAULT false, -- set when a submit answered 409 quote_expired
  sent_at            timestamptz,
  last_submit_at     timestamptz,
  give_up_at         timestamptz NOT NULL,
  next_submit_at     timestamptz,
  next_receipt_at    timestamptz,
  next_status_at     timestamptz,
  tries              integer NOT NULL DEFAULT 0,
  resolved_at        timestamptz,
  created_at         timestamptz NOT NULL,
  CHECK (source <> 'tx' OR (log_index IS NOT NULL AND transfer_amount IS NOT NULL)),
  CHECK (source <> 'hex' OR raw_hex IS NOT NULL),
  CHECK (result NOT IN ('accepted', 'superseded', 'refunded', 'failed') OR provider_order IS NOT NULL)
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_proof_log_idx
  ON shop_proof (chain_id, tx_hash, log_index) WHERE log_index IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_proof_unlogged_idx
  ON shop_proof (chain_id, tx_hash, offer_id) WHERE log_index IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_proof_order_idx
  ON shop_proof (provider_order) WHERE provider_order IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_proof_payment_accepted_idx
  ON shop_proof (payment_id) WHERE result = 'accepted'`,
  `CREATE INDEX IF NOT EXISTS shop_proof_user_op_idx
  ON shop_proof (chain_id, user_op_hash) WHERE user_op_hash IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS shop_proof_submit_idx ON shop_proof (next_submit_at)`,
  `CREATE INDEX IF NOT EXISTS shop_proof_receipt_idx ON shop_proof (next_receipt_at)`,
  `CREATE INDEX IF NOT EXISTS shop_proof_status_idx ON shop_proof (next_status_at)`,
  `CREATE INDEX IF NOT EXISTS shop_proof_superseded_idx
  ON shop_proof (payment_id) WHERE superseded_by_order IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS shop_proof_lookup (
  id           uuid PRIMARY KEY,
  quote_id     uuid NOT NULL REFERENCES shop_quote (id),
  method       text NOT NULL,
  asset        text,
  chain_id     integer NOT NULL,
  hash         text NOT NULL,
  next_try_at  timestamptz NOT NULL,
  tries        integer NOT NULL DEFAULT 0,
  done_at      timestamptz,
  created_at   timestamptz NOT NULL,
  UNIQUE (chain_id, hash, quote_id)
)`,
  `CREATE INDEX IF NOT EXISTS shop_proof_lookup_due_idx
  ON shop_proof_lookup (next_try_at) WHERE done_at IS NULL`,
  `ALTER TABLE shop_payment ADD COLUMN IF NOT EXISTS metadata text`,
  `ALTER TABLE shop_payment ADD COLUMN IF NOT EXISTS wallet_pubkey text`,
  `ALTER TABLE shop_payment ADD COLUMN IF NOT EXISTS v2_quote_key uuid`,
  `ALTER TABLE shop_payment ADD COLUMN IF NOT EXISTS paid_by text
  CHECK (paid_by IN ('lightning', 'spark'))`,
  `CREATE INDEX IF NOT EXISTS shop_payment_settle_due_idx
  ON shop_payment (next_settle_at) WHERE next_settle_at IS NOT NULL AND closed_at IS NULL`,
  `ALTER TABLE shop_quote ADD COLUMN IF NOT EXISTS version smallint NOT NULL DEFAULT 1
  CHECK (version IN (1, 2))`,
  `ALTER TABLE shop_quote ADD COLUMN IF NOT EXISTS method text`,
  `ALTER TABLE shop_quote ADD COLUMN IF NOT EXISTS asset text`,
  `ALTER TABLE shop_quote ADD COLUMN IF NOT EXISTS closed_at timestamptz`,
  `ALTER TABLE shop_quote ADD COLUMN IF NOT EXISTS scan_id uuid`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_quote_details_idx
  ON shop_quote (payment_id, scan_id, method, asset) WHERE version = 2 AND closed_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS shop_spark_proof (
  id           uuid PRIMARY KEY,
  payment_id   uuid NOT NULL REFERENCES shop_payment (id),
  quote_id     uuid NOT NULL REFERENCES shop_quote (id),
  transfer_id  text NOT NULL,
  status       text NOT NULL CHECK (status IN ('reported', 'settling', 'accepted', 'rejected')),
  reason       text CHECK (reason IN ('returned', 'mismatch', 'amount', 'time', 'used',
               'double')),
  next_try_at  timestamptz,
  give_up_at   timestamptz NOT NULL,
  resolved_at  timestamptz,
  created_at   timestamptz NOT NULL,
  CHECK ((status = 'rejected') = (reason IS NOT NULL)),
  CHECK ((status IN ('accepted', 'rejected')) = (resolved_at IS NOT NULL)),
  UNIQUE (quote_id, transfer_id)
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_spark_proof_transfer_idx
  ON shop_spark_proof (transfer_id)
  WHERE status IN ('settling', 'accepted') OR reason = 'double'`,
  `CREATE INDEX IF NOT EXISTS shop_spark_proof_payment_idx
  ON shop_spark_proof (payment_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS shop_spark_proof_due_idx
  ON shop_spark_proof (next_try_at) WHERE next_try_at IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS shop_second_receipt (
  id           uuid PRIMARY KEY,
  payment_id   uuid NOT NULL REFERENCES shop_payment (id),
  kind         text NOT NULL CHECK (kind IN ('lightning', 'spark')),
  ref          text NOT NULL,
  amount_sats  bigint NOT NULL CHECK (amount_sats > 0),
  created_at   timestamptz NOT NULL,
  UNIQUE (payment_id, kind, ref)
)`,
  `ALTER TABLE shop_spark_proof ADD COLUMN IF NOT EXISTS client_ref text`,
  `CREATE INDEX IF NOT EXISTS shop_spark_proof_transfer_lookup_idx
  ON shop_spark_proof (transfer_id)`,
  `ALTER TABLE shop_quote ADD COLUMN IF NOT EXISTS client_ref text`,
  `ALTER TABLE shop_spark_proof ADD COLUMN IF NOT EXISTS transfer_expires_at timestamptz`,
  `ALTER TABLE shop_proof_lookup ADD COLUMN IF NOT EXISTS hex_received_at timestamptz`,
];

/**
 * Apply {@link SHOP_PAYMENT_SCHEMA_SQL} in order. Idempotent. Runs after
 * `migratePosSchema` and before `migrateDbChangeSchema`.
 *
 * @param sql - Parameter-bound SQL client.
 * @returns Resolves when every statement has executed.
 */
export async function migrateShopPaymentSchema(sql: SqlClient): Promise<void> {
  for (const statement of SHOP_PAYMENT_SCHEMA_SQL) {
    await sql.execute(statement);
  }
}

/** Error text `PosStore.create` uses for a second unexpired pending charge. */
const PAYMENT_OPEN_ERROR = 'A payment is already open';

/** Epoch ms of a nullable instant; `null` sorts and compares as never. */
function ms(value: Date | null): number {
  return value === null ? Number.POSITIVE_INFINITY : value.getTime();
}

/** Comparator: ascending by `time`, then by `id`. */
function byTimeThenId<T extends { id: string }>(time: (row: T) => number): (a: T, b: T) => number {
  return (a, b) => time(a) - time(b) || a.id.localeCompare(b.id);
}

/** Oldest `createdAt` first, then `id`. */
const byCreated = byTimeThenId<{ id: string; createdAt: Date }>((row) => row.createdAt.getTime());

/**
 * An error shaped like a Postgres unique violation (SQLSTATE 23505), so the
 * in-memory store fails where the unique index would.
 */
function uniqueViolation(index: string): Error {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${index}"`), {
    code: '23505',
  });
}

/** Copy every defined patch value onto `row` (dates and arrays copied). */
function applyPatch(row: object, patch: object): void {
  const target = row as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      target[key] = structuredClone(value);
    }
  }
}

/** True when two distinct payment rows would break a unique index of `shop_payment`. */
function paymentsClash(a: ShopPayment, b: ShopPayment): boolean {
  return (
    a.id === b.id ||
    a.paymentHash === b.paymentHash ||
    (a.posChargeId !== null && a.posChargeId === b.posChargeId) ||
    (a.status === 'open' && b.status === 'open' && a.accountId === b.accountId)
  );
}

/** True when two distinct proof rows would break a unique index of `shop_proof`. */
function proofsClash(a: ShopProof, b: ShopProof): boolean {
  const sameTx = a.chainId === b.chainId && a.txHash === b.txHash;
  return (
    a.id === b.id ||
    (sameTx && a.logIndex !== null && a.logIndex === b.logIndex) ||
    (sameTx && a.logIndex === null && b.logIndex === null && a.offerId === b.offerId) ||
    (a.providerOrder !== null && a.providerOrder === b.providerOrder) ||
    (a.result === 'accepted' && b.result === 'accepted' && a.paymentId === b.paymentId)
  );
}

/** Whether `row` meets every set condition of `where`. */
function paymentMatches(row: ShopPayment, where: ShopPaymentWhere): boolean {
  return (
    (where.statuses === undefined || where.statuses.includes(row.status)) &&
    (where.replacements === undefined || row.replacements === where.replacements) &&
    (where.windowEndsAfter === undefined ||
      row.windowEndsAt.getTime() > where.windowEndsAfter.getTime()) &&
    (where.notClosed !== true || row.closedAt === null)
  );
}

/** Whether `row` meets every set condition of `where`. */
function proofMatches(row: ShopProof, where: ShopProofWhere): boolean {
  return (
    (where.results === undefined || where.results.includes(row.result)) &&
    (where.lastSubmitAtOrBefore === undefined ||
      row.lastSubmitAt === null ||
      row.lastSubmitAt.getTime() <= where.lastSubmitAtOrBefore.getTime())
  );
}

/**
 * Settlement order: `accepted` first, then charge-backed, then the in-memory
 * next read (or `nextSettleAt` when there is none), then `id`.
 */
function settleRank(row: ShopPayment): number {
  return (row.status === 'accepted' ? 2 : 0) + (row.posChargeId === null ? 0 : 1);
}

/** In-memory selection and order of each payment duty (the SQL of {@link PAYMENT_DUTY_SQL}). */
const PAYMENT_DUTY: Readonly<
  Record<
    ShopPaymentDuty,
    {
      due: (row: ShopPayment, nowMs: number, nextReads: ReadonlyMap<string, number>) => boolean;
      order: (nextReads: ReadonlyMap<string, number>) => (a: ShopPayment, b: ShopPayment) => number;
    }
  >
> = {
  settle: {
    due: (row, nowMs, nextReads) =>
      row.closedAt === null &&
      ms(row.nextSettleAt) <= nowMs &&
      (nextReads.get(row.id) ?? nowMs) <= nowMs,
    order: (nextReads) => (a, b) =>
      settleRank(b) - settleRank(a) ||
      byTimeThenId<ShopPayment>((row) => nextReads.get(row.id) ?? ms(row.nextSettleAt))(a, b),
  },
  history: {
    due: (row, nowMs) => ms(row.nextHistoryAt) <= nowMs,
    order: () => byTimeThenId((row) => ms(row.nextHistoryAt)),
  },
};

/**
 * Whether the order-status duty follows a proof: it holds an order, its
 * next status read is set, and it is not refused as `tx_used`. Every stop
 * of the duty (a final status, the 24 h stop, a replaced order, a `tx_used`
 * refusal) clears `next_status_at` or the order, so a stopped proof fails
 * this. The duty selects these proofs once `next_status_at` is due
 * ({@link PROOF_DUTY_SQL}, the same conditions), and a status read is
 * applied only while the proof, read again under its locks, still meets it.
 *
 * @param proof - Stored proof.
 * @returns `true` while the duty follows it.
 */
export function followsOrderStatus(
  proof: Pick<ShopProof, 'providerOrder' | 'nextStatusAt' | 'result' | 'refusal'>,
): boolean {
  return (
    proof.nextStatusAt !== null &&
    proof.providerOrder !== null &&
    !(proof.result === 'refused' && proof.refusal === 'tx_used')
  );
}

/** In-memory selection and order of each proof duty (the SQL of {@link PROOF_DUTY_SQL}). */
const PROOF_DUTY: Readonly<
  Record<
    ShopProofDuty,
    { due: (row: ShopProof, nowMs: number) => boolean; at: (row: ShopProof) => number }
  >
> = {
  receipt: {
    due: (row, nowMs) => ms(row.nextReceiptAt) <= nowMs,
    at: (row) => ms(row.nextReceiptAt),
  },
  submit: {
    due: (row, nowMs) =>
      ms(row.nextSubmitAt) <= nowMs &&
      row.result === null &&
      row.providerOrder === null &&
      !row.submitStopped &&
      row.logIndex !== null,
    at: (row) => ms(row.nextSubmitAt),
  },
  status: {
    due: (row, nowMs) => followsOrderStatus(row) && ms(row.nextStatusAt) <= nowMs,
    at: (row) => ms(row.nextStatusAt),
  },
  stuck: {
    due: (row, nowMs) =>
      row.result === null && row.providerOrder === null && row.giveUpAt.getTime() <= nowMs,
    at: (row) => row.giveUpAt.getTime(),
  },
};

/** The in-memory tables, each in insertion order; v1 quotes and v2 details are kept apart. */
interface ShopTables {
  payments: ShopPayment[];
  quotes: ShopQuote[];
  offers: ShopOffer[];
  proofs: ShopProof[];
  lookups: ShopProofLookup[];
  details: ShopDetails[];
  sparkProofs: ShopSparkProof[];
  secondReceipts: ShopSecondReceipt[];
}

/** True when a Spark proof row holds its transfer ID for its payment. */
function holdsTransfer(row: ShopSparkProof): boolean {
  return row.status === 'settling' || row.status === 'accepted' || row.reason === 'double';
}

/** Keys of the signal a changed payment raises: its id and its account's id. */
function noteChange(changed: Set<string>, row: Pick<ShopPayment, 'id' | 'accountId'>): void {
  changed.add(row.id);
  changed.add(row.accountId);
}

/**
 * Proof columns whose change raises the signal: what the event streams of
 * `shop-evm-events.ts` follow next depends on them. The other columns are
 * schedules of the watcher.
 */
const SIGNALLED_PROOF_KEYS: readonly (keyof ShopProofPatch)[] = [
  'logIndex',
  'result',
  'providerOrder',
  'sentAt',
];

/** Whether a proof update raises the signal of its payment. */
function isSignalled(patch: ShopProofPatch): boolean {
  return SIGNALLED_PROOF_KEYS.some((key) => patch[key] !== undefined);
}

/** {@link ShopTx} over the in-memory tables; charge calls go to a {@link PosStore}. */
class InMemoryShopTx implements ShopTx {
  readonly #t: ShopTables;
  readonly #pos: PosStore;
  readonly #claims: PaymentHashClaims;
  /** Hashes whose shop side this transaction claimed; released again on rollback. */
  readonly claimed: string[] = [];
  /** Ids of the payments this transaction changed and of their accounts. */
  readonly changed = new Set<string>();
  /** Takes the Spark transfer claims of this transaction back; run on rollback. */
  readonly undoClaims: (() => void)[] = [];
  readonly sparkClaims: SparkTransferClaims;

  /**
   * Bind the transaction view to the store's tables, the charge store, and
   * the claim maps.
   *
   * @param tables - The store's tables (shared, mutated in place).
   * @param pos - Charge store that charge calls delegate to.
   * @param claims - The in-process payment hash claim shared with `pos`.
   * @param sparkClaims - The in-process claims on Spark transfers.
   */
  constructor(
    tables: ShopTables,
    pos: PosStore,
    claims: PaymentHashClaims,
    sparkClaims: InMemorySparkTransferClaims,
  ) {
    this.#t = tables;
    this.#pos = pos;
    this.#claims = claims;
    this.sparkClaims = {
      claim: async (use) => {
        const { result, undo } = sparkClaims.claimWithUndo(use);
        this.undoClaims.push(undo);
        return result;
      },
      refuse: (use) => sparkClaims.refuse(use),
    };
  }

  /** No-op: the shared in-process map is the claim, written by `insertPayment`. */
  async claimPaymentHash(): Promise<void> {}

  /** No-op: the store already serialises whole transactions. */
  async lockAccount(): Promise<void> {}

  /** The charge, or `null` (`findChargeForPayment({ chargeId })`). */
  async lockCharge(chargeId: string): Promise<PosCharge | null> {
    return (await this.#pos.findChargeForPayment({ chargeId })) ?? null;
  }

  /** The charge, or `null` (`findChargeForPayment({ chargeId })`). */
  async getCharge(chargeId: string): Promise<PosCharge | null> {
    return (await this.#pos.findChargeForPayment({ chargeId })) ?? null;
  }

  /** The charges of the payments a Spark proof paid, oldest first. */
  async chargesPaidBySpark(sinceMs: number): Promise<PosCharge[]> {
    const paid = this.#t.payments.filter(
      (row) =>
        row.posChargeId !== null &&
        row.paidBy === 'spark' &&
        row.nextSettleAt !== null &&
        row.closedAt === null,
    );
    const charges = await Promise.all(paid.map((row) => this.getCharge(row.posChargeId!)));
    return charges
      .filter((row) => row !== null)
      .filter((row) => row.sparkInvoice !== null && row.expiresAt.getTime() > sinceMs)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /** Same as {@link InMemoryShopTx.getPayment}. */
  lockPayment(paymentId: string): Promise<ShopPayment | null> {
    return this.getPayment(paymentId);
  }

  /** Copies of the payment's proofs, by `id`. */
  async lockProofs(paymentId: string): Promise<ShopProof[]> {
    return structuredClone(
      this.#t.proofs
        .filter((row) => row.paymentId === paymentId)
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  }

  /** Copies of the payments' proofs, by `id`. */
  async lockProofsOf(paymentIds: readonly string[]): Promise<ShopProof[]> {
    return structuredClone(
      this.#t.proofs
        .filter((row) => paymentIds.includes(row.paymentId))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  }

  /** Same as {@link InMemoryShopTx.getQuote}. */
  lockQuote(quoteId: string): Promise<ShopQuote | null> {
    return this.getQuote(quoteId);
  }

  /** `PosStore.currentPending`. */
  pendingCharge(accountId: string, nowMs: number): Promise<PosCharge | null> {
    return this.#pos.currentPending(accountId, nowMs);
  }

  /** `PosStore.create`; its `A payment is already open` refusal becomes `false`. */
  async insertCharge(row: PosCharge): Promise<boolean> {
    try {
      await this.#pos.create(row);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === PAYMENT_OPEN_ERROR) {
        return false;
      }
      throw error;
    }
  }

  /** `PosStore.cancelPending`. */
  cancelPendingCharge(accountId: string, nowMs: number): Promise<PosCharge | null> {
    return this.#pos.cancelPending(accountId, nowMs);
  }

  /** `PosStore.markPaid`. */
  markChargePaid(chargeId: string, paidAtMs: number): Promise<PosCharge | null> {
    return this.#pos.markPaid(chargeId, paidAtMs);
  }

  /** Id of the charge the hash is recorded against, or `null`. */
  async chargeIdForInvoice(paymentHash: string): Promise<string | null> {
    return (await this.#pos.findChargeForPayment({ paymentHash }))?.id ?? null;
  }

  /** `PosStore.deleteInvoice`. */
  deleteChargeInvoice(paymentHash: string): Promise<void> {
    return this.#pos.deleteInvoice(paymentHash);
  }

  /** A copy of the first payment matching `match`, or `null`. */
  #payment(match: (row: ShopPayment) => boolean): ShopPayment | null {
    const row = this.#t.payments.find(match);
    return row === undefined ? null : structuredClone(row);
  }

  /** A copy of the payment, or `null`. */
  async getPayment(id: string): Promise<ShopPayment | null> {
    return this.#payment((row) => row.id === id);
  }

  /** A copy of the account's `open` payment, or `null`. */
  async openPayment(accountId: string): Promise<ShopPayment | null> {
    return this.#payment((row) => row.accountId === accountId && row.status === 'open');
  }

  /** A copy of the charge's payment, or `null`. */
  async paymentForCharge(chargeId: string): Promise<ShopPayment | null> {
    return this.#payment((row) => row.posChargeId === chargeId);
  }

  /** A copy of the payment holding the hash, or `null`. */
  async paymentForHash(paymentHash: string): Promise<ShopPayment | null> {
    return this.#payment((row) => row.paymentHash === paymentHash);
  }

  /**
   * Store a copy unless the payment hash claim or a unique index would refuse
   * it. The claim map is read and written in the same synchronous step as
   * the push: a hash held by another charge's invoice row or by another
   * payment refuses; this charge's own invoice row (step 4) does not.
   */
  async insertPayment(row: ShopPayment): Promise<boolean> {
    const holder = this.#claims.holder(row.paymentHash);
    if (
      (holder !== null &&
        (holder.paymentId !== null ||
          (holder.chargeId !== null && holder.chargeId !== row.posChargeId))) ||
      this.#t.payments.some((other) => paymentsClash(row, other))
    ) {
      return false;
    }
    this.#t.payments.push(structuredClone(row));
    this.#claims.claimShop(row.paymentHash, row.id, row.posChargeId);
    this.claimed.push(row.paymentHash);
    noteChange(this.changed, row);
    return true;
  }

  /**
   * Patch the payment when `where` holds.
   *
   * @throws Error with code `23505` when the patch opens a second payment of the account.
   */
  async updatePayment(
    id: string,
    where: ShopPaymentWhere,
    patch: ShopPaymentPatch,
  ): Promise<ShopPayment | null> {
    const row = this.#t.payments.find((candidate) => candidate.id === id);
    if (row === undefined || !paymentMatches(row, where)) {
      return null;
    }
    const next = structuredClone(row);
    applyPatch(next, patch);
    if (this.#t.payments.some((other) => other !== row && paymentsClash(next, other))) {
      throw uniqueViolation('shop_payment_account_open_idx');
    }
    applyPatch(row, patch);
    noteChange(this.changed, row);
    return structuredClone(row);
  }

  /** End `open` payments whose window has passed. */
  async endLapsedWindows(nowMs: number): Promise<ShopPayment[]> {
    const ended: ShopPayment[] = [];
    for (const row of this.#t.payments) {
      if (row.status === 'open' && row.windowEndsAt.getTime() <= nowMs) {
        row.status = 'ended';
        row.endReason = 'window';
        row.endedAt = new Date(nowMs);
        noteChange(this.changed, row);
        ended.push(structuredClone(row));
      }
    }
    return ended;
  }

  /** Copies of the payments due for `duty`, in the duty's order (see {@link ShopTx.duePayments}). */
  async duePayments(
    duty: ShopPaymentDuty,
    nowMs: number,
    limit: number,
    nextReads: ReadonlyMap<string, number> = new Map(),
  ): Promise<ShopPayment[]> {
    const { due, order } = PAYMENT_DUTY[duty];
    return structuredClone(
      this.#t.payments
        .filter((row) => due(row, nowMs, nextReads))
        .sort(order(nextReads))
        .slice(0, limit),
    );
  }

  /** Copies of the account's payments that are neither `paid` nor closed, oldest first. */
  async unsettledPayments(accountId: string): Promise<ShopPayment[]> {
    return structuredClone(
      this.#t.payments
        .filter(
          (row) => row.accountId === accountId && row.status !== 'paid' && row.closedAt === null,
        )
        .sort(byCreated),
    );
  }

  /**
   * Store a copy of the quote.
   *
   * @throws Error with code `23505` when the id exists.
   */
  async insertQuote(row: ShopQuote): Promise<void> {
    if (this.#t.quotes.some((other) => other.id === row.id)) {
      throw uniqueViolation('shop_quote_pkey');
    }
    this.#t.quotes.push(structuredClone(row));
  }

  /** Replace the quote's expiry and served array. */
  async updateQuote(
    id: string,
    patch: Pick<ShopQuote, 'expiresAt' | 'transferAmounts'>,
  ): Promise<ShopQuote | null> {
    const row = this.#t.quotes.find((candidate) => candidate.id === id);
    if (row === undefined) {
      return null;
    }
    row.expiresAt = new Date(patch.expiresAt.getTime());
    row.transferAmounts = structuredClone(patch.transferAmounts);
    return structuredClone(row);
  }

  /** A copy of the quote (v2 details as a quote without served amounts), or `null`. */
  async getQuote(id: string): Promise<ShopQuote | null> {
    const row = this.#t.quotes.find((candidate) => candidate.id === id);
    if (row !== undefined) {
      return structuredClone(row);
    }
    const details = await this.getDetails(id);
    return details === null
      ? null
      : {
          id: details.id,
          paymentId: details.paymentId,
          expiresAt: details.expiresAt,
          transferAmounts: [],
          createdAt: details.createdAt,
        };
  }

  /** Copies of the payment's quotes, oldest first. */
  async quotesOf(paymentId: string): Promise<ShopQuote[]> {
    return structuredClone(
      this.#t.quotes.filter((row) => row.paymentId === paymentId).sort(byCreated),
    );
  }

  /**
   * Store copies; an offer whose deposit address exists is dropped.
   *
   * @throws Error with code `23505` on a duplicate id or `(quote, method, asset)`.
   */
  async insertOffers(rows: readonly ShopOffer[]): Promise<ShopOffer[]> {
    const inserted: ShopOffer[] = [];
    for (const row of rows) {
      const offers = this.#t.offers;
      if (offers.some((other) => other.depositAddress === row.depositAddress)) {
        continue;
      }
      if (
        offers.some(
          (other) =>
            other.id === row.id ||
            (other.quoteId === row.quoteId &&
              other.method === row.method &&
              other.asset === row.asset),
        )
      ) {
        throw uniqueViolation('shop_offer_quote_id_method_asset_key');
      }
      offers.push(structuredClone(row));
      inserted.push(structuredClone(row));
      await this.#noteOffer(row);
    }
    return inserted;
  }

  /** Raise the signal of the payment an offer was issued for. */
  async #noteOffer(offer: ShopOffer): Promise<void> {
    const quote = await this.getQuote(offer.quoteId);
    if (quote !== null) {
      this.changed.add(quote.paymentId);
    }
  }

  /** A copy of the offer, or `null`. */
  async getOffer(id: string): Promise<ShopOffer | null> {
    const row = this.#t.offers.find((candidate) => candidate.id === id);
    return row === undefined ? null : structuredClone(row);
  }

  /** Copies of the quote's offers by `createdAt`, then `id` (as the SQL store). */
  async offersOf(quoteId: string): Promise<ShopOffer[]> {
    return structuredClone(this.#t.offers.filter((row) => row.quoteId === quoteId).sort(byCreated));
  }

  /** Set `detailIssuedAt` when still null. */
  async markDetailIssued(offerId: string, atMs: number): Promise<boolean> {
    const row = this.#t.offers.find((candidate) => candidate.id === offerId);
    if (row === undefined || row.detailIssuedAt !== null) {
      return false;
    }
    row.detailIssuedAt = new Date(atMs);
    await this.#noteOffer(row);
    return true;
  }

  /** Store a copy unless a unique index would refuse it. */
  async insertProof(row: ShopProof): Promise<boolean> {
    if (this.#t.proofs.some((other) => proofsClash(row, other))) {
      return false;
    }
    this.#t.proofs.push(structuredClone(row));
    this.changed.add(row.paymentId);
    return true;
  }

  /** A copy of the proof, or `null`. */
  async getProof(id: string): Promise<ShopProof | null> {
    const row = this.#t.proofs.find((candidate) => candidate.id === id);
    return row === undefined ? null : structuredClone(row);
  }

  /** Copies of the payment's proofs, oldest first. */
  async proofsOf(paymentId: string): Promise<ShopProof[]> {
    return structuredClone(
      this.#t.proofs.filter((row) => row.paymentId === paymentId).sort(byCreated),
    );
  }

  /** Copies of the proofs matching `selector`, oldest first. */
  async findProofs(selector: ShopProofSelector): Promise<ShopProof[]> {
    const match =
      'providerOrder' in selector
        ? (row: ShopProof): boolean => row.providerOrder === selector.providerOrder
        : 'txHash' in selector
          ? (row: ShopProof): boolean =>
              row.chainId === selector.chainId && row.txHash === selector.txHash
          : (row: ShopProof): boolean =>
              row.chainId === selector.chainId && row.userOpHash === selector.userOpHash;
    return structuredClone(this.#t.proofs.filter(match).sort(byCreated));
  }

  /** Patch the proof when `where` holds; `'conflict'` when a unique index would refuse it. */
  async updateProof(
    id: string,
    where: ShopProofWhere,
    patch: ShopProofPatch,
  ): Promise<ShopProof | null | 'conflict'> {
    const row = this.#t.proofs.find((candidate) => candidate.id === id);
    if (row === undefined || !proofMatches(row, where)) {
      return null;
    }
    const next = structuredClone(row);
    applyPatch(next, patch);
    if (this.#t.proofs.some((other) => other !== row && proofsClash(next, other))) {
      return 'conflict';
    }
    applyPatch(row, patch);
    if (isSignalled(patch)) {
      this.changed.add(row.paymentId);
    }
    return structuredClone(row);
  }

  /** Remove the proof, if present. */
  async deleteProof(id: string): Promise<void> {
    const index = this.#t.proofs.findIndex((row) => row.id === id);
    if (index !== -1) {
      this.#t.proofs.splice(index, 1);
    }
  }

  /** Copies of the proofs due for `duty`, by the duty's column, then `id`. */
  async dueProofs(duty: ShopProofDuty, nowMs: number, limit: number): Promise<ShopProof[]> {
    const { due, at } = PROOF_DUTY[duty];
    return structuredClone(
      this.#t.proofs
        .filter((row) => due(row, nowMs))
        .sort(byTimeThenId(at))
        .slice(0, limit),
    );
  }

  /** Lookups of the quote, done or not. */
  async countLookups(quoteId: string): Promise<number> {
    return this.#t.lookups.filter((row) => row.quoteId === quoteId).length;
  }

  /** Store a copy unless the id or `(chainId, hash, quoteId)` exists. */
  async insertLookup(row: ShopProofLookup): Promise<boolean> {
    if (
      this.#t.lookups.some(
        (other) =>
          other.id === row.id ||
          (other.chainId === row.chainId &&
            other.hash === row.hash &&
            other.quoteId === row.quoteId),
      )
    ) {
      return false;
    }
    this.#t.lookups.push(structuredClone(row));
    return true;
  }

  /** A copy of the lookup, or `null`. */
  async findLookup(
    chainId: number,
    hash: string,
    quoteId: string,
  ): Promise<ShopProofLookup | null> {
    const row = this.#t.lookups.find(
      (candidate) =>
        candidate.chainId === chainId && candidate.hash === hash && candidate.quoteId === quoteId,
    );
    return row === undefined ? null : structuredClone(row);
  }

  /** Patch the lookup; `null` when it does not exist. */
  async updateLookup(id: string, patch: ShopProofLookupPatch): Promise<ShopProofLookup | null> {
    const row = this.#t.lookups.find((candidate) => candidate.id === id);
    if (row === undefined) {
      return null;
    }
    applyPatch(row, patch);
    return structuredClone(row);
  }

  /** Copies of the open lookups due at `nowMs`, by `nextTryAt`, then `id`. */
  async dueLookups(nowMs: number, limit: number): Promise<ShopProofLookup[]> {
    return structuredClone(
      this.#t.lookups
        .filter((row) => row.doneAt === null && row.nextTryAt.getTime() <= nowMs)
        .sort(byTimeThenId((row) => row.nextTryAt.getTime()))
        .slice(0, limit),
    );
  }

  /** Store a copy unless open details of the scan, method, and asset exist. */
  async insertDetails(row: ShopDetails): Promise<boolean> {
    if (
      row.closedAt === null &&
      this.#t.details.some(
        (other) =>
          other.closedAt === null &&
          other.paymentId === row.paymentId &&
          other.scanId === row.scanId &&
          other.method === row.method &&
          other.asset === row.asset,
      )
    ) {
      return false;
    }
    this.#t.details.push(structuredClone(row));
    return true;
  }

  /** A copy of the details, or `null`. */
  async getDetails(id: string): Promise<ShopDetails | null> {
    const row = this.#t.details.find((candidate) => candidate.id === id);
    return row === undefined ? null : structuredClone(row);
  }

  /** Copies of the payment's details, oldest first. */
  async detailsOf(paymentId: string): Promise<ShopDetails[]> {
    return structuredClone(
      this.#t.details.filter((row) => row.paymentId === paymentId).sort(byCreated),
    );
  }

  /** Set `closedAt` when still null. */
  async closeDetails(id: string, atMs: number): Promise<void> {
    const row = this.#t.details.find((candidate) => candidate.id === id);
    if (row !== undefined && row.closedAt === null) {
      row.closedAt = new Date(atMs);
    }
  }

  /** Store a copy unless the details already have the transfer ID. */
  async insertSparkProof(row: ShopSparkProof): Promise<boolean> {
    if (
      this.#t.sparkProofs.some(
        (other) => other.quoteId === row.quoteId && other.transferId === row.transferId,
      )
    ) {
      return false;
    }
    this.#t.sparkProofs.push(structuredClone(row));
    return true;
  }

  /** Copies of the payment's Spark proofs, oldest first. */
  async sparkProofsOf(paymentId: string): Promise<ShopSparkProof[]> {
    return structuredClone(
      this.#t.sparkProofs.filter((row) => row.paymentId === paymentId).sort(byCreated),
    );
  }

  /** Copies of the transfer's Spark proofs, oldest first. */
  async sparkProofsFor(transferId: string): Promise<ShopSparkProof[]> {
    return structuredClone(
      this.#t.sparkProofs.filter((row) => row.transferId === transferId).sort(byCreated),
    );
  }

  /** Patch the Spark proof; `'conflict'` when another row holds its transfer ID. */
  async updateSparkProof(
    id: string,
    patch: ShopSparkProofPatch,
  ): Promise<ShopSparkProof | null | 'conflict'> {
    const row = this.#t.sparkProofs.find((candidate) => candidate.id === id);
    if (row === undefined) {
      return null;
    }
    const next = structuredClone(row);
    applyPatch(next, patch);
    if (
      holdsTransfer(next) &&
      this.#t.sparkProofs.some(
        (other) => other !== row && holdsTransfer(other) && other.transferId === next.transferId,
      )
    ) {
      return 'conflict';
    }
    applyPatch(row, patch);
    if (next.resolvedAt !== null) {
      this.changed.add(next.paymentId);
    }
    return next;
  }

  /** Copies of the due Spark proofs, by `nextTryAt`, then `id`. */
  async dueSparkProofs(nowMs: number, limit: number): Promise<ShopSparkProof[]> {
    return structuredClone(
      this.#t.sparkProofs
        .filter((row) => ms(row.nextTryAt) <= nowMs)
        .sort(byTimeThenId((row) => ms(row.nextTryAt)))
        .slice(0, limit),
    );
  }

  /** Store a copy unless the payment already has the receipt. */
  async insertSecondReceipt(row: ShopSecondReceipt): Promise<boolean> {
    if (
      this.#t.secondReceipts.some(
        (other) =>
          other.paymentId === row.paymentId && other.kind === row.kind && other.ref === row.ref,
      )
    ) {
      return false;
    }
    this.#t.secondReceipts.push(structuredClone(row));
    return true;
  }

  /** Copies of the payment's second receipts, oldest first. */
  async secondReceiptsOf(paymentId: string): Promise<ShopSecondReceipt[]> {
    return structuredClone(
      this.#t.secondReceipts.filter((row) => row.paymentId === paymentId).sort(byCreated),
    );
  }
}

/**
 * Process-local {@link ShopPaymentStore} for tests and boots without a
 * database. Whole transactions run one at a time in call order; a rejected
 * callback restores every shop table to its state before the callback and
 * releases the payment hashes and Spark transfers it claimed (charge changes go to the
 * given {@link PosStore} and are not undone). The payment hash claim is the
 * in-process {@link PaymentHashClaims} map it shares with an
 * `InMemoryPosStore`. Every row handed out is a caller-owned copy. Calling
 * `transaction` from inside a transaction waits forever.
 */
export class InMemoryShopPaymentStore implements ShopPaymentStore {
  readonly signal = new ShopSignal();
  readonly #tables: ShopTables = {
    payments: [],
    quotes: [],
    offers: [],
    proofs: [],
    lookups: [],
    details: [],
    sparkProofs: [],
    secondReceipts: [],
  };
  readonly #pos: PosStore;
  readonly #claims: PaymentHashClaims;
  readonly #sparkClaims: InMemorySparkTransferClaims;
  #tail: Promise<void> = Promise.resolve();

  /**
   * Create empty tables whose charge calls go to `pos`.
   *
   * @param pos - Charge store the charge calls delegate to.
   * @param claims - The payment hash claim map; default the
   *   `paymentHashClaims` of `pos` when it is an `InMemoryPosStore`, else a
   *   new map.
   * @param sparkClaims - The claims on Spark transfers, shared with the
   *   workers that credit Spark invoices.
   */
  constructor(
    pos: PosStore,
    claims?: PaymentHashClaims,
    sparkClaims: InMemorySparkTransferClaims = new InMemorySparkTransferClaims(),
  ) {
    this.#pos = pos;
    this.#sparkClaims = sparkClaims;
    this.#claims =
      claims ?? (pos instanceof InMemoryPosStore ? pos.paymentHashClaims : new PaymentHashClaims());
  }

  /**
   * Run `run` after every earlier transaction has finished.
   *
   * @param run - Callback receiving the transaction.
   * @returns The callback result.
   * @throws Whatever `run` rejects with, after the shop tables are restored.
   */
  transaction<T>(run: (tx: ShopTx) => Promise<T>): Promise<T> {
    const result = this.#tail.then(() => this.#run(run));
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Run one transaction on a snapshot of the shop tables.
   *
   * @param run - Callback receiving the transaction.
   * @returns The callback result.
   * @throws Whatever `run` rejects with, after the shop tables are restored.
   */
  async #run<T>(run: (tx: ShopTx) => Promise<T>): Promise<T> {
    const snapshot = structuredClone(this.#tables);
    const tx = new InMemoryShopTx(this.#tables, this.#pos, this.#claims, this.#sparkClaims);
    try {
      const result = await run(tx);
      this.signal.raise(tx.changed);
      return result;
    } catch (error) {
      this.#tables.payments.splice(0, Infinity, ...snapshot.payments);
      this.#tables.quotes.splice(0, Infinity, ...snapshot.quotes);
      this.#tables.offers.splice(0, Infinity, ...snapshot.offers);
      this.#tables.proofs.splice(0, Infinity, ...snapshot.proofs);
      this.#tables.lookups.splice(0, Infinity, ...snapshot.lookups);
      this.#tables.details.splice(0, Infinity, ...snapshot.details);
      this.#tables.sparkProofs.splice(0, Infinity, ...snapshot.sparkProofs);
      this.#tables.secondReceipts.splice(0, Infinity, ...snapshot.secondReceipts);
      for (const paymentHash of tx.claimed) {
        this.#claims.release(paymentHash, 'shop');
      }
      tx.undoClaims.forEach((undo) => undo());
      throw error;
    }
  }
}

/** A `timestamptz` as the driver returns it. */
type SqlTime = Date | string;
/** An integer column as the driver returns it (`bigint` may arrive as a string). */
type SqlInt = number | string | bigint;

/** Row shape selected from `shop_payment`. */
interface PaymentSqlRow {
  id: string;
  account_id: string;
  amount_sats: SqlInt;
  pos_charge_id: string | null;
  bolt11: string;
  payment_hash: string;
  bolt11_expires_at: SqlTime;
  status: string;
  end_reason: string | null;
  window_ends_at: SqlTime;
  replacements: SqlInt;
  next_settle_at: SqlTime | null;
  next_history_at: SqlTime | null;
  history_offset: SqlInt;
  successor_wait_until: SqlTime | null;
  created_at: SqlTime;
  accepted_at: SqlTime | null;
  paid_at: SqlTime | null;
  ended_at: SqlTime | null;
  closed_at: SqlTime | null;
  metadata: string | null;
  wallet_pubkey: string | null;
  v2_quote_key: string | null;
  paid_by: string | null;
}

/** Row shape selected from `shop_quote` for v2 details. */
interface DetailsSqlRow {
  id: string;
  payment_id: string;
  method: string;
  asset: string;
  expires_at: SqlTime;
  created_at: SqlTime;
  closed_at: SqlTime | null;
  scan_id: string;
  client_ref: string | null;
}

/** Row shape selected from `shop_spark_proof`. */
interface SparkProofSqlRow {
  id: string;
  payment_id: string;
  quote_id: string;
  transfer_id: string;
  status: string;
  reason: string | null;
  next_try_at: SqlTime | null;
  give_up_at: SqlTime;
  resolved_at: SqlTime | null;
  created_at: SqlTime;
  client_ref: string | null;
  transfer_expires_at: SqlTime | null;
}

/** Row shape selected from `shop_second_receipt`. */
interface SecondReceiptSqlRow {
  id: string;
  payment_id: string;
  kind: string;
  ref: string;
  amount_sats: SqlInt;
  created_at: SqlTime;
}

/** Row shape selected from `shop_quote`. */
interface QuoteSqlRow {
  id: string;
  payment_id: string;
  expires_at: SqlTime;
  transfer_amounts: unknown;
  created_at: SqlTime;
}

/** Row shape selected from `shop_offer`. */
interface OfferSqlRow {
  id: string;
  quote_id: string;
  method: string;
  chain_id: SqlInt;
  asset: string;
  token_address: string;
  deposit_address: string;
  amount_in: SqlInt;
  required_amount_in: SqlInt | null;
  max_accepted_amount_in: SqlInt | null;
  decimals: SqlInt;
  min_fee: SqlInt;
  provider_ref: string;
  idempotency_key: string;
  expires_at: SqlTime;
  detail_issued_at: SqlTime | null;
  created_at: SqlTime;
}

/** Row shape selected from `shop_proof`. */
interface ProofSqlRow {
  id: string;
  offer_id: string;
  payment_id: string;
  source: string;
  chain_id: SqlInt;
  tx_hash: string;
  log_index: SqlInt | null;
  user_op_hash: string | null;
  raw_hex: string | null;
  transfer_amount: SqlInt | null;
  idempotency_key: string;
  result: string | null;
  provider_order: string | null;
  superseded_by_order: string | null;
  order_status: string | null;
  order_found_at: SqlTime | null;
  refusal: string | null;
  submit_stopped: boolean;
  sent_at: SqlTime | null;
  last_submit_at: SqlTime | null;
  give_up_at: SqlTime;
  next_submit_at: SqlTime | null;
  next_receipt_at: SqlTime | null;
  next_status_at: SqlTime | null;
  tries: SqlInt;
  resolved_at: SqlTime | null;
  created_at: SqlTime;
}

/** Row shape selected from `shop_proof_lookup`. */
interface LookupSqlRow {
  id: string;
  quote_id: string;
  method: string;
  asset: string | null;
  chain_id: SqlInt;
  hash: string;
  next_try_at: SqlTime;
  tries: SqlInt;
  done_at: SqlTime | null;
  created_at: SqlTime;
  hex_received_at: SqlTime | null;
}

/** Columns of `shop_payment`, in {@link PaymentSqlRow} order. */
const PAYMENT_COLUMNS =
  'id, account_id, amount_sats, pos_charge_id, bolt11, payment_hash, bolt11_expires_at, status, ' +
  'end_reason, window_ends_at, replacements, next_settle_at, next_history_at, history_offset, ' +
  'successor_wait_until, created_at, accepted_at, paid_at, ended_at, closed_at, metadata, ' +
  'wallet_pubkey, v2_quote_key, paid_by';
/** Columns of `shop_quote` for v2 details (`version` is 2). */
const DETAILS_COLUMNS =
  'id, payment_id, method, asset, expires_at, created_at, closed_at, scan_id, client_ref';
/** Columns of `shop_spark_proof`. */
const SPARK_PROOF_COLUMNS =
  'id, payment_id, quote_id, transfer_id, status, reason, next_try_at, give_up_at, ' +
  'resolved_at, created_at, client_ref, transfer_expires_at';
/** Columns of `shop_second_receipt`. */
const SECOND_RECEIPT_COLUMNS = 'id, payment_id, kind, ref, amount_sats, created_at';
/** Columns of `shop_quote`. */
const QUOTE_COLUMNS = 'id, payment_id, expires_at, transfer_amounts, created_at';
/** Columns of `shop_offer`. */
const OFFER_COLUMNS =
  'id, quote_id, method, chain_id, asset, token_address, deposit_address, amount_in, ' +
  'required_amount_in, max_accepted_amount_in, decimals, min_fee, provider_ref, ' +
  'idempotency_key, expires_at, detail_issued_at, created_at';
/** Columns of `shop_proof`. */
const PROOF_COLUMNS =
  'id, offer_id, payment_id, source, chain_id, tx_hash, log_index, user_op_hash, raw_hex, ' +
  'transfer_amount, idempotency_key, result, provider_order, superseded_by_order, order_status, ' +
  'order_found_at, refusal, submit_stopped, sent_at, last_submit_at, give_up_at, ' +
  'next_submit_at, next_receipt_at, next_status_at, tries, resolved_at, created_at';
/** Columns of `shop_proof_lookup`. */
const LOOKUP_COLUMNS =
  'id, quote_id, method, asset, chain_id, hash, next_try_at, tries, done_at, created_at, ' +
  'hex_received_at';

/** Patch key to column of `shop_payment`; the only identifiers an update writes. */
const PAYMENT_PATCH_COLUMNS: Readonly<Record<keyof ShopPaymentPatch, string>> = {
  status: 'status',
  endReason: 'end_reason',
  replacements: 'replacements',
  nextSettleAt: 'next_settle_at',
  nextHistoryAt: 'next_history_at',
  historyOffset: 'history_offset',
  successorWaitUntil: 'successor_wait_until',
  acceptedAt: 'accepted_at',
  paidAt: 'paid_at',
  endedAt: 'ended_at',
  closedAt: 'closed_at',
  v2QuoteKey: 'v2_quote_key',
  paidBy: 'paid_by',
};

/** Patch key to column of `shop_spark_proof`. */
const SPARK_PROOF_PATCH_COLUMNS: Readonly<Record<keyof ShopSparkProofPatch, string>> = {
  status: 'status',
  reason: 'reason',
  nextTryAt: 'next_try_at',
  resolvedAt: 'resolved_at',
  transferExpiresAt: 'transfer_expires_at',
};

/** Patch key to column of `shop_proof`. */
const PROOF_PATCH_COLUMNS: Readonly<Record<keyof ShopProofPatch, string>> = {
  offerId: 'offer_id',
  txHash: 'tx_hash',
  logIndex: 'log_index',
  userOpHash: 'user_op_hash',
  transferAmount: 'transfer_amount',
  idempotencyKey: 'idempotency_key',
  result: 'result',
  providerOrder: 'provider_order',
  supersededByOrder: 'superseded_by_order',
  orderStatus: 'order_status',
  orderFoundAt: 'order_found_at',
  refusal: 'refusal',
  submitStopped: 'submit_stopped',
  sentAt: 'sent_at',
  lastSubmitAt: 'last_submit_at',
  giveUpAt: 'give_up_at',
  nextSubmitAt: 'next_submit_at',
  nextReceiptAt: 'next_receipt_at',
  nextStatusAt: 'next_status_at',
  tries: 'tries',
  resolvedAt: 'resolved_at',
};

/** Patch key to column of `shop_proof_lookup`. */
const LOOKUP_PATCH_COLUMNS: Readonly<Record<keyof ShopProofLookupPatch, string>> = {
  nextTryAt: 'next_try_at',
  tries: 'tries',
  doneAt: 'done_at',
  hexReceivedAt: 'hex_received_at',
};

/**
 * `WHERE` and `ORDER BY` of each payment duty; `$1` is now, `$2` the limit,
 * and `next_read.at` the in-memory next read of the payment (`$3` ids, `$4`
 * times; null when it has none).
 */
const PAYMENT_DUTY_SQL: Readonly<Record<ShopPaymentDuty, string>> = {
  settle: `closed_at IS NULL AND next_settle_at <= $1
  AND (next_read.at IS NULL OR next_read.at <= $1)
ORDER BY (status = 'accepted') DESC, (pos_charge_id IS NOT NULL) DESC, COALESCE(next_read.at, next_settle_at), id`,
  history: `next_history_at <= $1
ORDER BY next_history_at, id`,
};

/**
 * `WHERE` and `ORDER BY` of each proof duty; `$1` is now, `$2` the limit.
 * `status` is {@link followsOrderStatus} with a due `next_status_at`
 * (`next_status_at <= $1` is false for null); a Postgres test pins the two
 * equal.
 */
const PROOF_DUTY_SQL: Readonly<Record<ShopProofDuty, string>> = {
  receipt: `next_receipt_at <= $1
ORDER BY next_receipt_at, id`,
  submit: `next_submit_at <= $1 AND result IS NULL AND provider_order IS NULL AND NOT submit_stopped
  AND log_index IS NOT NULL
ORDER BY next_submit_at, id`,
  status: `next_status_at <= $1 AND provider_order IS NOT NULL
  AND NOT (result IS NOT DISTINCT FROM 'refused' AND refusal IS NOT DISTINCT FROM 'tx_used')
ORDER BY next_status_at, id`,
  stuck: `result IS NULL AND provider_order IS NULL AND give_up_at <= $1
ORDER BY give_up_at, id`,
};

/** Savepoint that guards a statement whose unique violation is an answer, not a failure. */
const GUARD_SAVEPOINT = 'shop_store_guard';

/** Returned by {@link PostgresShopTx} guard when the statement hit a unique index. */
const CONFLICT = Symbol('conflict');

/** Copy a driver timestamp into a caller-owned `Date`. */
function asDate(value: SqlTime): Date {
  return new Date(value);
}

/** Nullable {@link asDate}. */
function asMaybeDate(value: SqlTime | null): Date | null {
  return value === null ? null : asDate(value);
}

/** Nullable `numeric` as a decimal string. */
function asMaybeDecimal(value: SqlInt | null): string | null {
  return value === null ? null : String(value);
}

/** Bind value: instants as ISO strings, everything else unchanged. */
function bind(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

/** `$1, $2, …, $count`. */
function placeholders(count: number): string {
  return Array.from({ length: count }, (_, index) => `$${index + 1}`).join(', ');
}

/** Map a `shop_payment` row. */
function mapPayment(row: PaymentSqlRow): ShopPayment {
  return {
    id: row.id,
    accountId: row.account_id,
    amountSats: Number(row.amount_sats),
    posChargeId: row.pos_charge_id,
    bolt11: row.bolt11,
    paymentHash: row.payment_hash,
    bolt11ExpiresAt: asDate(row.bolt11_expires_at),
    status: row.status as ShopPaymentStatus,
    endReason: row.end_reason as ShopEndReason | null,
    windowEndsAt: asDate(row.window_ends_at),
    replacements: Number(row.replacements),
    nextSettleAt: asMaybeDate(row.next_settle_at),
    nextHistoryAt: asMaybeDate(row.next_history_at),
    historyOffset: Number(row.history_offset),
    successorWaitUntil: asMaybeDate(row.successor_wait_until),
    createdAt: asDate(row.created_at),
    acceptedAt: asMaybeDate(row.accepted_at),
    paidAt: asMaybeDate(row.paid_at),
    endedAt: asMaybeDate(row.ended_at),
    closedAt: asMaybeDate(row.closed_at),
    metadata: row.metadata,
    walletPubkey: row.wallet_pubkey,
    v2QuoteKey: row.v2_quote_key,
    paidBy: row.paid_by as ShopPaidBy | null,
  };
}

/** Map a `shop_quote` row with `version` 2. */
function mapDetails(row: DetailsSqlRow): ShopDetails {
  return {
    id: row.id,
    paymentId: row.payment_id,
    scanId: row.scan_id,
    method: row.method,
    asset: row.asset,
    expiresAt: asDate(row.expires_at),
    createdAt: asDate(row.created_at),
    closedAt: asMaybeDate(row.closed_at),
    clientRef: row.client_ref,
  };
}

/** Map a `shop_spark_proof` row. */
function mapSparkProof(row: SparkProofSqlRow): ShopSparkProof {
  return {
    id: row.id,
    paymentId: row.payment_id,
    quoteId: row.quote_id,
    transferId: row.transfer_id,
    status: row.status as ShopSparkProofStatus,
    reason: row.reason as ShopSparkRejection | null,
    nextTryAt: asMaybeDate(row.next_try_at),
    giveUpAt: asDate(row.give_up_at),
    resolvedAt: asMaybeDate(row.resolved_at),
    createdAt: asDate(row.created_at),
    clientRef: row.client_ref,
    transferExpiresAt: asMaybeDate(row.transfer_expires_at),
  };
}

/** Map a `shop_second_receipt` row. */
function mapSecondReceipt(row: SecondReceiptSqlRow): ShopSecondReceipt {
  return {
    id: row.id,
    paymentId: row.payment_id,
    kind: row.kind as ShopPaidBy,
    ref: row.ref,
    amountSats: Number(row.amount_sats),
    createdAt: asDate(row.created_at),
  };
}

/** Map a `shop_quote` row; `transfer_amounts` arrives parsed or as JSON text. */
function mapQuote(row: QuoteSqlRow): ShopQuote {
  const amounts: unknown =
    typeof row.transfer_amounts === 'string'
      ? JSON.parse(row.transfer_amounts)
      : structuredClone(row.transfer_amounts);
  return {
    id: row.id,
    paymentId: row.payment_id,
    expiresAt: asDate(row.expires_at),
    transferAmounts: amounts as ShopTransferAmount[],
    createdAt: asDate(row.created_at),
  };
}

/** Map a `shop_offer` row. */
function mapOffer(row: OfferSqlRow): ShopOffer {
  return {
    id: row.id,
    quoteId: row.quote_id,
    method: row.method,
    chainId: Number(row.chain_id),
    asset: row.asset as ShopAsset,
    tokenAddress: row.token_address,
    depositAddress: row.deposit_address,
    amountIn: String(row.amount_in),
    requiredAmountIn: asMaybeDecimal(row.required_amount_in),
    maxAcceptedAmountIn: asMaybeDecimal(row.max_accepted_amount_in),
    decimals: Number(row.decimals),
    minFee: String(row.min_fee),
    providerRef: row.provider_ref,
    idempotencyKey: row.idempotency_key,
    expiresAt: asDate(row.expires_at),
    detailIssuedAt: asMaybeDate(row.detail_issued_at),
    createdAt: asDate(row.created_at),
  };
}

/** Map a `shop_proof` row. */
function mapProof(row: ProofSqlRow): ShopProof {
  return {
    id: row.id,
    offerId: row.offer_id,
    paymentId: row.payment_id,
    source: row.source as ShopProofSource,
    chainId: Number(row.chain_id),
    txHash: row.tx_hash,
    logIndex: row.log_index === null ? null : Number(row.log_index),
    userOpHash: row.user_op_hash,
    rawHex: row.raw_hex,
    transferAmount: asMaybeDecimal(row.transfer_amount),
    idempotencyKey: row.idempotency_key,
    result: row.result as ShopProofResult | null,
    providerOrder: row.provider_order,
    supersededByOrder: row.superseded_by_order,
    orderStatus: row.order_status,
    orderFoundAt: asMaybeDate(row.order_found_at),
    refusal: row.refusal as ShopProofRefusal | null,
    submitStopped: row.submit_stopped,
    sentAt: asMaybeDate(row.sent_at),
    lastSubmitAt: asMaybeDate(row.last_submit_at),
    giveUpAt: asDate(row.give_up_at),
    nextSubmitAt: asMaybeDate(row.next_submit_at),
    nextReceiptAt: asMaybeDate(row.next_receipt_at),
    nextStatusAt: asMaybeDate(row.next_status_at),
    tries: Number(row.tries),
    resolvedAt: asMaybeDate(row.resolved_at),
    createdAt: asDate(row.created_at),
  };
}

/** Map a `shop_proof_lookup` row. */
function mapLookup(row: LookupSqlRow): ShopProofLookup {
  return {
    id: row.id,
    quoteId: row.quote_id,
    method: row.method,
    asset: row.asset,
    chainId: Number(row.chain_id),
    hash: row.hash,
    nextTryAt: asDate(row.next_try_at),
    tries: Number(row.tries),
    doneAt: asMaybeDate(row.done_at),
    createdAt: asDate(row.created_at),
    hexReceivedAt: asMaybeDate(row.hex_received_at),
  };
}

/**
 * `SET` list of the defined patch values, binding each into `params`. Only
 * columns from `columns` are written; an empty patch writes `id = id`.
 */
function setList(
  columns: Readonly<Record<string, string>>,
  patch: object,
  params: unknown[],
): string {
  const sets: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = columns[key];
    if (column !== undefined && value !== undefined) {
      params.push(bind(value));
      sets.push(`${column} = $${params.length}`);
    }
  }
  return sets.length === 0 ? 'id = id' : sets.join(', ');
}

/** {@link ShopTx} on one Postgres transaction connection. */
class PostgresShopTx implements ShopTx {
  readonly #tx: MergeTx;
  readonly #pos: PostgresPosStore;
  /** Ids of the payments this transaction changed and of their accounts. */
  readonly changed = new Set<string>();
  readonly sparkClaims: SparkTransferClaims;

  /**
   * Bind the statements to one reserved transaction connection, with a
   * `PostgresPosStore` on the same connection for the charge calls.
   *
   * @param tx - The reserved transaction connection.
   */
  constructor(tx: MergeTx) {
    this.#tx = tx;
    this.sparkClaims = PostgresSparkTransferClaims.within(tx);
    this.#pos = new PostgresPosStore({
      query: (text, params) => tx.query(text, params),
      execute: async (text, params) => {
        await tx.query(text, params);
      },
    });
  }

  /**
   * Run `run` under a savepoint; a unique violation rolls back to it and
   * yields {@link CONFLICT}, any other error propagates.
   */
  async #guard<T>(run: () => Promise<T>): Promise<T | typeof CONFLICT> {
    await this.#tx.query(`SAVEPOINT ${GUARD_SAVEPOINT}`);
    let value: T;
    try {
      value = await run();
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      await this.#tx.query(`ROLLBACK TO SAVEPOINT ${GUARD_SAVEPOINT}`);
      await this.#tx.query(`RELEASE SAVEPOINT ${GUARD_SAVEPOINT}`);
      return CONFLICT;
    }
    await this.#tx.query(`RELEASE SAVEPOINT ${GUARD_SAVEPOINT}`);
    return value;
  }

  /** `SELECT pg_advisory_xact_lock($1, $2)` on the hash's namespace and first 32 bits. */
  async claimPaymentHash(paymentHash: string): Promise<void> {
    await this.#tx.query(PAYMENT_HASH_CLAIM_SQL, [
      PAYMENT_HASH_LOCK_NAMESPACE,
      paymentHashLockKey(paymentHash),
    ]);
  }

  /** `SELECT … FOR UPDATE` on the account row; a malformed id locks nothing. */
  async lockAccount(accountId: string): Promise<void> {
    if (UUID_PATTERN.test(accountId)) {
      await this.#tx.query(`SELECT id FROM account WHERE id = $1 FOR UPDATE`, [accountId]);
    }
  }

  /** Lock the charge row, then read it through `PostgresPosStore`. */
  async lockCharge(chargeId: string): Promise<PosCharge | null> {
    if (!UUID_PATTERN.test(chargeId)) {
      return null;
    }
    const locked = await this.#tx.query<{ id: string }>(
      `SELECT id FROM pos_charge WHERE id = $1 FOR UPDATE`,
      [chargeId],
    );
    if (locked.length === 0) {
      return null;
    }
    return (await this.#pos.findChargeForPayment({ chargeId })) ?? null;
  }

  /** The charge without a lock (`PosStore.findChargeForPayment`); a malformed id reads nothing. */
  async getCharge(chargeId: string): Promise<PosCharge | null> {
    return (await this.#pos.findChargeForPayment({ chargeId })) ?? null;
  }

  /** The ids from the payments still read (`shop_payment_settle_due_idx`), then each charge. */
  async chargesPaidBySpark(sinceMs: number): Promise<PosCharge[]> {
    const rows = await this.#tx.query<{ id: string }>(
      `SELECT c.id FROM shop_payment p
JOIN pos_charge c ON c.id = p.pos_charge_id
WHERE p.paid_by = 'spark' AND p.next_settle_at IS NOT NULL AND p.closed_at IS NULL
AND c.spark_invoice IS NOT NULL AND c.expires_at > $1
ORDER BY c.created_at, c.id`,
      [new Date(sinceMs).toISOString()],
    );
    const charges: PosCharge[] = [];
    for (const { id } of rows) {
      const charge = await this.#pos.findChargeForPayment({ chargeId: id });
      /* v8 ignore next -- the row was just read, and no path deletes a charge */
      if (charge !== undefined) {
        charges.push(charge);
      }
    }
    return charges;
  }

  /** One payment with `FOR UPDATE`, or `null`. */
  async lockPayment(paymentId: string): Promise<ShopPayment | null> {
    return UUID_PATTERN.test(paymentId) ? this.#onePayment('id = $1 FOR UPDATE', paymentId) : null;
  }

  /** The payment's proofs in one `SELECT … ORDER BY id FOR UPDATE`; a malformed id locks nothing. */
  async lockProofs(paymentId: string): Promise<ShopProof[]> {
    if (!UUID_PATTERN.test(paymentId)) {
      return [];
    }
    const rows = await this.#tx.query<ProofSqlRow>(
      `SELECT ${PROOF_COLUMNS} FROM shop_proof WHERE payment_id = $1 ORDER BY id FOR UPDATE`,
      [paymentId],
    );
    return rows.map(mapProof);
  }

  /**
   * The payments' proofs in one `SELECT … ORDER BY id FOR UPDATE`, the ids
   * bound as one `uuid[]` literal; malformed ids are skipped, and none left
   * locks nothing.
   */
  async lockProofsOf(paymentIds: readonly string[]): Promise<ShopProof[]> {
    const ids = paymentIds.filter((id) => UUID_PATTERN.test(id));
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.#tx.query<ProofSqlRow>(
      `SELECT ${PROOF_COLUMNS} FROM shop_proof WHERE payment_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [postgresTextArrayLiteral(ids)],
    );
    return rows.map(mapProof);
  }

  /** One quote with `FOR UPDATE`, or `null`. */
  async lockQuote(quoteId: string): Promise<ShopQuote | null> {
    return this.#oneQuote('FOR UPDATE', quoteId);
  }

  /** `PostgresPosStore.currentPending` on this transaction. */
  pendingCharge(accountId: string, nowMs: number): Promise<PosCharge | null> {
    return this.#pos.currentPending(accountId, nowMs);
  }

  /** `PostgresPosStore.create` under a savepoint; a unique violation becomes `false`. */
  async insertCharge(row: PosCharge): Promise<boolean> {
    return (await this.#guard(() => this.#pos.create(row))) !== CONFLICT;
  }

  /** `PostgresPosStore.cancelPending` on this transaction. */
  cancelPendingCharge(accountId: string, nowMs: number): Promise<PosCharge | null> {
    return this.#pos.cancelPending(accountId, nowMs);
  }

  /** `PostgresPosStore.markPaid` on this transaction. */
  markChargePaid(chargeId: string, paidAtMs: number): Promise<PosCharge | null> {
    return this.#pos.markPaid(chargeId, paidAtMs);
  }

  /** Id of the charge the hash is recorded against, or `null`. */
  async chargeIdForInvoice(paymentHash: string): Promise<string | null> {
    return (await this.#pos.findChargeForPayment({ paymentHash }))?.id ?? null;
  }

  /** `PostgresPosStore.deleteInvoice` on this transaction. */
  deleteChargeInvoice(paymentHash: string): Promise<void> {
    return this.#pos.deleteInvoice(paymentHash);
  }

  /** First payment matching `condition` (`$1` = `value`), or `null`. */
  async #onePayment(condition: string, value: string): Promise<ShopPayment | null> {
    const rows = await this.#tx.query<PaymentSqlRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM shop_payment WHERE ${condition}`,
      [value],
    );
    const row = rows[0];
    return row === undefined ? null : mapPayment(row);
  }

  /** One payment by id, or `null`; a malformed id runs no query. */
  async getPayment(id: string): Promise<ShopPayment | null> {
    return UUID_PATTERN.test(id) ? this.#onePayment('id = $1', id) : null;
  }

  /** The account's `open` payment, or `null`. */
  async openPayment(accountId: string): Promise<ShopPayment | null> {
    return UUID_PATTERN.test(accountId)
      ? this.#onePayment(`account_id = $1 AND status = 'open'`, accountId)
      : null;
  }

  /** The charge's payment, or `null`. */
  async paymentForCharge(chargeId: string): Promise<ShopPayment | null> {
    return UUID_PATTERN.test(chargeId) ? this.#onePayment('pos_charge_id = $1', chargeId) : null;
  }

  /** The payment holding the hash, or `null`. */
  paymentForHash(paymentHash: string): Promise<ShopPayment | null> {
    return this.#onePayment('payment_hash = $1', paymentHash);
  }

  /** `INSERT … ON CONFLICT DO NOTHING RETURNING id`. */
  async insertPayment(row: ShopPayment): Promise<boolean> {
    const values = [
      row.id,
      row.accountId,
      row.amountSats,
      row.posChargeId,
      row.bolt11,
      row.paymentHash,
      row.bolt11ExpiresAt,
      row.status,
      row.endReason,
      row.windowEndsAt,
      row.replacements,
      row.nextSettleAt,
      row.nextHistoryAt,
      row.historyOffset,
      row.successorWaitUntil,
      row.createdAt,
      row.acceptedAt,
      row.paidAt,
      row.endedAt,
      row.closedAt,
      row.metadata,
      row.walletPubkey,
      row.v2QuoteKey,
      row.paidBy,
    ];
    const rows = await this.#tx.query<{ id: string }>(
      `INSERT INTO shop_payment (${PAYMENT_COLUMNS})
VALUES (${placeholders(values.length)})
ON CONFLICT DO NOTHING
RETURNING id`,
      values.map(bind),
    );
    if (rows.length === 0) {
      return false;
    }
    noteChange(this.changed, row);
    return true;
  }

  /** One conditional `UPDATE … RETURNING`. */
  async updatePayment(
    id: string,
    where: ShopPaymentWhere,
    patch: ShopPaymentPatch,
  ): Promise<ShopPayment | null> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    const params: unknown[] = [id];
    const sets = setList(PAYMENT_PATCH_COLUMNS, patch, params);
    const conditions = ['id = $1'];
    if (where.statuses !== undefined) {
      params.push(postgresTextArrayLiteral(where.statuses));
      conditions.push(`status = ANY($${params.length}::text[])`);
    }
    if (where.replacements !== undefined) {
      params.push(where.replacements);
      conditions.push(`replacements = $${params.length}`);
    }
    if (where.windowEndsAfter !== undefined) {
      params.push(bind(where.windowEndsAfter));
      conditions.push(`window_ends_at > $${params.length}`);
    }
    if (where.notClosed === true) {
      conditions.push('closed_at IS NULL');
    }
    const rows = await this.#tx.query<PaymentSqlRow>(
      `UPDATE shop_payment
SET ${sets}
WHERE ${conditions.join(' AND ')}
RETURNING ${PAYMENT_COLUMNS}`,
      params,
    );
    return this.#changedPayments(rows)[0] ?? null;
  }

  /** Map updated payment rows and note them for the signal. */
  #changedPayments(rows: readonly PaymentSqlRow[]): ShopPayment[] {
    const payments = rows.map(mapPayment);
    for (const payment of payments) {
      noteChange(this.changed, payment);
    }
    return payments;
  }

  /**
   * End lapsed `open` payments in one `UPDATE … RETURNING` whose rows are
   * first locked in the order of their ids
   * (`SELECT … ORDER BY id FOR UPDATE`), the order `lockPaymentsForProofs`
   * takes them in.
   */
  async endLapsedWindows(nowMs: number): Promise<ShopPayment[]> {
    const rows = await this.#tx.query<PaymentSqlRow>(
      `WITH due AS MATERIALIZED (
  SELECT id FROM shop_payment
  WHERE status = 'open' AND window_ends_at <= $1
  ORDER BY id
  FOR UPDATE
)
UPDATE shop_payment
SET status = 'ended', end_reason = 'window', ended_at = $1
WHERE id IN (SELECT id FROM due) AND status = 'open' AND window_ends_at <= $1
RETURNING ${PAYMENT_COLUMNS}`,
      [new Date(nowMs).toISOString()],
    );
    return this.#changedPayments(rows);
  }

  /** Payments due for `duty` (see {@link PAYMENT_DUTY_SQL} and {@link ShopTx.duePayments}). */
  async duePayments(
    duty: ShopPaymentDuty,
    nowMs: number,
    limit: number,
    nextReads: ReadonlyMap<string, number> = new Map(),
  ): Promise<ShopPayment[]> {
    const scheduled = [...nextReads];
    const rows = await this.#tx.query<PaymentSqlRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM shop_payment
LEFT JOIN unnest($3::uuid[], $4::timestamptz[]) AS next_read (payment_id, at)
  ON next_read.payment_id = shop_payment.id
WHERE ${PAYMENT_DUTY_SQL[duty]}
LIMIT $2`,
      [
        new Date(nowMs).toISOString(),
        limit,
        postgresTextArrayLiteral(scheduled.map(([id]) => id)),
        postgresTextArrayLiteral(scheduled.map(([, atMs]) => new Date(atMs).toISOString())),
      ],
    );
    return rows.map(mapPayment);
  }

  /** The account's payments that are neither `paid` nor closed, oldest first. */
  async unsettledPayments(accountId: string): Promise<ShopPayment[]> {
    if (!UUID_PATTERN.test(accountId)) {
      return [];
    }
    const rows = await this.#tx.query<PaymentSqlRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM shop_payment
WHERE account_id = $1 AND status <> 'paid' AND closed_at IS NULL
ORDER BY created_at, id`,
      [accountId],
    );
    return rows.map(mapPayment);
  }

  /** Plain `INSERT`; a duplicate id raises 23505. */
  async insertQuote(row: ShopQuote): Promise<void> {
    await this.#tx.query(
      `INSERT INTO shop_quote (${QUOTE_COLUMNS}) VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        row.id,
        row.paymentId,
        bind(row.expiresAt),
        JSON.stringify(row.transferAmounts),
        bind(row.createdAt),
      ],
    );
  }

  /** `UPDATE shop_quote SET expires_at, transfer_amounts … RETURNING`. */
  async updateQuote(
    id: string,
    patch: Pick<ShopQuote, 'expiresAt' | 'transferAmounts'>,
  ): Promise<ShopQuote | null> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    const rows = await this.#tx.query<QuoteSqlRow>(
      `UPDATE shop_quote
SET expires_at = $2, transfer_amounts = $3::jsonb
WHERE id = $1
RETURNING ${QUOTE_COLUMNS}`,
      [id, bind(patch.expiresAt), JSON.stringify(patch.transferAmounts)],
    );
    const row = rows[0];
    return row === undefined ? null : mapQuote(row);
  }

  /** One quote by id with an optional lock suffix, or `null`. */
  async #oneQuote(suffix: string, id: string): Promise<ShopQuote | null> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    const rows = await this.#tx.query<QuoteSqlRow>(
      `SELECT ${QUOTE_COLUMNS} FROM shop_quote WHERE id = $1 ${suffix}`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? null : mapQuote(row);
  }

  /** One quote, or `null`. */
  getQuote(id: string): Promise<ShopQuote | null> {
    return this.#oneQuote('', id);
  }

  /** The payment's v1 quotes by `created_at`, then `id`. */
  async quotesOf(paymentId: string): Promise<ShopQuote[]> {
    if (!UUID_PATTERN.test(paymentId)) {
      return [];
    }
    const rows = await this.#tx.query<QuoteSqlRow>(
      `SELECT ${QUOTE_COLUMNS} FROM shop_quote WHERE payment_id = $1 AND version = 1
ORDER BY created_at, id`,
      [paymentId],
    );
    return rows.map(mapQuote);
  }

  /** One `INSERT … ON CONFLICT (deposit_address) DO NOTHING` per offer, in input order. */
  async insertOffers(rows: readonly ShopOffer[]): Promise<ShopOffer[]> {
    const inserted: ShopOffer[] = [];
    for (const row of rows) {
      const values = [
        row.id,
        row.quoteId,
        row.method,
        row.chainId,
        row.asset,
        row.tokenAddress,
        row.depositAddress,
        row.amountIn,
        row.requiredAmountIn,
        row.maxAcceptedAmountIn,
        row.decimals,
        row.minFee,
        row.providerRef,
        row.idempotencyKey,
        row.expiresAt,
        row.detailIssuedAt,
        row.createdAt,
      ];
      const [stored] = await this.#tx.query<{ payment_id: string }>(
        `INSERT INTO shop_offer (${OFFER_COLUMNS})
VALUES (${placeholders(values.length)})
ON CONFLICT (deposit_address) DO NOTHING
RETURNING (SELECT payment_id FROM shop_quote WHERE shop_quote.id = quote_id) AS payment_id`,
        values.map(bind),
      );
      if (stored !== undefined) {
        inserted.push(structuredClone(row));
        this.changed.add(stored.payment_id);
      }
    }
    return inserted;
  }

  /** One offer, or `null`. */
  async getOffer(id: string): Promise<ShopOffer | null> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    const rows = await this.#tx.query<OfferSqlRow>(
      `SELECT ${OFFER_COLUMNS} FROM shop_offer WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? null : mapOffer(row);
  }

  /** The quote's offers by `created_at`, then `id` (no insertion-sequence column exists). */
  async offersOf(quoteId: string): Promise<ShopOffer[]> {
    if (!UUID_PATTERN.test(quoteId)) {
      return [];
    }
    const rows = await this.#tx.query<OfferSqlRow>(
      `SELECT ${OFFER_COLUMNS} FROM shop_offer WHERE quote_id = $1 ORDER BY created_at, id`,
      [quoteId],
    );
    return rows.map(mapOffer);
  }

  /** `UPDATE … WHERE detail_issued_at IS NULL`. */
  async markDetailIssued(offerId: string, atMs: number): Promise<boolean> {
    if (!UUID_PATTERN.test(offerId)) {
      return false;
    }
    const [row] = await this.#tx.query<{ payment_id: string }>(
      `UPDATE shop_offer SET detail_issued_at = $2
WHERE id = $1 AND detail_issued_at IS NULL
RETURNING (SELECT payment_id FROM shop_quote WHERE shop_quote.id = quote_id) AS payment_id`,
      [offerId, new Date(atMs).toISOString()],
    );
    if (row === undefined) {
      return false;
    }
    this.changed.add(row.payment_id);
    return true;
  }

  /** `INSERT … ON CONFLICT DO NOTHING RETURNING id`. */
  async insertProof(row: ShopProof): Promise<boolean> {
    const values = [
      row.id,
      row.offerId,
      row.paymentId,
      row.source,
      row.chainId,
      row.txHash,
      row.logIndex,
      row.userOpHash,
      row.rawHex,
      row.transferAmount,
      row.idempotencyKey,
      row.result,
      row.providerOrder,
      row.supersededByOrder,
      row.orderStatus,
      row.orderFoundAt,
      row.refusal,
      row.submitStopped,
      row.sentAt,
      row.lastSubmitAt,
      row.giveUpAt,
      row.nextSubmitAt,
      row.nextReceiptAt,
      row.nextStatusAt,
      row.tries,
      row.resolvedAt,
      row.createdAt,
    ];
    const rows = await this.#tx.query<{ id: string }>(
      `INSERT INTO shop_proof (${PROOF_COLUMNS})
VALUES (${placeholders(values.length)})
ON CONFLICT DO NOTHING
RETURNING id`,
      values.map(bind),
    );
    if (rows.length > 0) {
      this.changed.add(row.paymentId);
    }
    return rows.length > 0;
  }

  /** Proofs matching `condition`, oldest first. */
  async #proofs(condition: string, params: readonly unknown[]): Promise<ShopProof[]> {
    const rows = await this.#tx.query<ProofSqlRow>(
      `SELECT ${PROOF_COLUMNS} FROM shop_proof WHERE ${condition} ORDER BY created_at, id`,
      params,
    );
    return rows.map(mapProof);
  }

  /** One proof, or `null`. */
  async getProof(id: string): Promise<ShopProof | null> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    return (await this.#proofs('id = $1', [id]))[0] ?? null;
  }

  /** The payment's proofs, oldest first. */
  async proofsOf(paymentId: string): Promise<ShopProof[]> {
    return UUID_PATTERN.test(paymentId) ? this.#proofs('payment_id = $1', [paymentId]) : [];
  }

  /** Proofs matching `selector`, oldest first. */
  findProofs(selector: ShopProofSelector): Promise<ShopProof[]> {
    if ('providerOrder' in selector) {
      return this.#proofs('provider_order = $1', [selector.providerOrder]);
    }
    return 'txHash' in selector
      ? this.#proofs('chain_id = $1 AND tx_hash = $2', [selector.chainId, selector.txHash])
      : this.#proofs('chain_id = $1 AND user_op_hash = $2', [
          selector.chainId,
          selector.userOpHash,
        ]);
  }

  /** One conditional `UPDATE … RETURNING` under a savepoint. */
  async updateProof(
    id: string,
    where: ShopProofWhere,
    patch: ShopProofPatch,
  ): Promise<ShopProof | null | 'conflict'> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    const params: unknown[] = [id];
    const sets = setList(PROOF_PATCH_COLUMNS, patch, params);
    const conditions = ['id = $1'];
    if (where.results !== undefined) {
      params.push(
        postgresTextArrayLiteral(
          where.results.filter((result): result is ShopProofResult => result !== null),
        ),
      );
      const listed = `result = ANY($${params.length}::text[])`;
      conditions.push(where.results.includes(null) ? `(result IS NULL OR ${listed})` : listed);
    }
    if (where.lastSubmitAtOrBefore !== undefined) {
      params.push(bind(where.lastSubmitAtOrBefore));
      conditions.push(`(last_submit_at IS NULL OR last_submit_at <= $${params.length})`);
    }
    const rows = await this.#guard(() =>
      this.#tx.query<ProofSqlRow>(
        `UPDATE shop_proof
SET ${sets}
WHERE ${conditions.join(' AND ')}
RETURNING ${PROOF_COLUMNS}`,
        params,
      ),
    );
    if (rows === CONFLICT) {
      return 'conflict';
    }
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    if (isSignalled(patch)) {
      this.changed.add(row.payment_id);
    }
    return mapProof(row);
  }

  /** `DELETE FROM shop_proof WHERE id = $1`. */
  async deleteProof(id: string): Promise<void> {
    if (UUID_PATTERN.test(id)) {
      await this.#tx.query(`DELETE FROM shop_proof WHERE id = $1`, [id]);
    }
  }

  /** Proofs due for `duty` (see {@link PROOF_DUTY_SQL}). */
  async dueProofs(duty: ShopProofDuty, nowMs: number, limit: number): Promise<ShopProof[]> {
    const rows = await this.#tx.query<ProofSqlRow>(
      `SELECT ${PROOF_COLUMNS} FROM shop_proof
WHERE ${PROOF_DUTY_SQL[duty]}
LIMIT $2`,
      [new Date(nowMs).toISOString(), limit],
    );
    return rows.map(mapProof);
  }

  /** `count(*)` of every lookup row of the quote, done or not. */
  async countLookups(quoteId: string): Promise<number> {
    if (!UUID_PATTERN.test(quoteId)) {
      return 0;
    }
    const rows = await this.#tx.query<{ total: SqlInt }>(
      `SELECT count(*) AS total FROM shop_proof_lookup WHERE quote_id = $1`,
      [quoteId],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** `INSERT … ON CONFLICT DO NOTHING RETURNING id`. */
  async insertLookup(row: ShopProofLookup): Promise<boolean> {
    const values = [
      row.id,
      row.quoteId,
      row.method,
      row.asset,
      row.chainId,
      row.hash,
      row.nextTryAt,
      row.tries,
      row.doneAt,
      row.createdAt,
      row.hexReceivedAt,
    ];
    const rows = await this.#tx.query<{ id: string }>(
      `INSERT INTO shop_proof_lookup (${LOOKUP_COLUMNS})
VALUES (${placeholders(values.length)})
ON CONFLICT DO NOTHING
RETURNING id`,
      values.map(bind),
    );
    return rows.length > 0;
  }

  /** The lookup of `(chainId, hash, quoteId)`, or `null`. */
  async findLookup(
    chainId: number,
    hash: string,
    quoteId: string,
  ): Promise<ShopProofLookup | null> {
    if (!UUID_PATTERN.test(quoteId)) {
      return null;
    }
    const rows = await this.#tx.query<LookupSqlRow>(
      `SELECT ${LOOKUP_COLUMNS} FROM shop_proof_lookup
WHERE chain_id = $1 AND hash = $2 AND quote_id = $3`,
      [chainId, hash, quoteId],
    );
    const row = rows[0];
    return row === undefined ? null : mapLookup(row);
  }

  /** `UPDATE … RETURNING` of the defined patch values. */
  async updateLookup(id: string, patch: ShopProofLookupPatch): Promise<ShopProofLookup | null> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    const params: unknown[] = [id];
    const sets = setList(LOOKUP_PATCH_COLUMNS, patch, params);
    const rows = await this.#tx.query<LookupSqlRow>(
      `UPDATE shop_proof_lookup SET ${sets} WHERE id = $1 RETURNING ${LOOKUP_COLUMNS}`,
      params,
    );
    const row = rows[0];
    return row === undefined ? null : mapLookup(row);
  }

  /** Open lookups due at `nowMs`, by `next_try_at`, then `id`. */
  async dueLookups(nowMs: number, limit: number): Promise<ShopProofLookup[]> {
    const rows = await this.#tx.query<LookupSqlRow>(
      `SELECT ${LOOKUP_COLUMNS} FROM shop_proof_lookup
WHERE done_at IS NULL AND next_try_at <= $1
ORDER BY next_try_at, id
LIMIT $2`,
      [new Date(nowMs).toISOString(), limit],
    );
    return rows.map(mapLookup);
  }

  /** `INSERT … ON CONFLICT DO NOTHING RETURNING id` with `version` 2 and no served amounts. */
  async insertDetails(row: ShopDetails): Promise<boolean> {
    const rows = await this.#tx.query<{ id: string }>(
      `INSERT INTO shop_quote (${DETAILS_COLUMNS}, transfer_amounts, version)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '[]'::jsonb, 2)
ON CONFLICT (payment_id, scan_id, method, asset) WHERE version = 2 AND closed_at IS NULL DO NOTHING
RETURNING id`,
      [
        row.id,
        row.paymentId,
        row.method,
        row.asset,
        row.expiresAt,
        row.createdAt,
        row.closedAt,
        row.scanId,
        row.clientRef,
      ].map(bind),
    );
    return rows.length > 0;
  }

  /** One `version` 2 quote row, or `null`. */
  async getDetails(id: string): Promise<ShopDetails | null> {
    if (!UUID_PATTERN.test(id)) {
      return null;
    }
    const rows = await this.#tx.query<DetailsSqlRow>(
      `SELECT ${DETAILS_COLUMNS} FROM shop_quote WHERE id = $1 AND version = 2`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? null : mapDetails(row);
  }

  /** The payment's `version` 2 quote rows by `created_at`, then `id`. */
  async detailsOf(paymentId: string): Promise<ShopDetails[]> {
    const rows = await this.#tx.query<DetailsSqlRow>(
      `SELECT ${DETAILS_COLUMNS} FROM shop_quote WHERE payment_id = $1 AND version = 2
ORDER BY created_at, id`,
      [paymentId],
    );
    return rows.map(mapDetails);
  }

  /** `UPDATE … WHERE closed_at IS NULL`. */
  async closeDetails(id: string, atMs: number): Promise<void> {
    await this.#tx.query(
      `UPDATE shop_quote SET closed_at = $2 WHERE id = $1 AND version = 2 AND closed_at IS NULL`,
      [id, new Date(atMs).toISOString()],
    );
  }

  /** `INSERT … ON CONFLICT DO NOTHING RETURNING id`. */
  async insertSparkProof(row: ShopSparkProof): Promise<boolean> {
    const values = [
      row.id,
      row.paymentId,
      row.quoteId,
      row.transferId,
      row.status,
      row.reason,
      row.nextTryAt,
      row.giveUpAt,
      row.resolvedAt,
      row.createdAt,
      row.clientRef,
      row.transferExpiresAt,
    ];
    const rows = await this.#tx.query<{ id: string }>(
      `INSERT INTO shop_spark_proof (${SPARK_PROOF_COLUMNS})
VALUES (${placeholders(values.length)})
ON CONFLICT DO NOTHING
RETURNING id`,
      values.map(bind),
    );
    return rows.length > 0;
  }

  /** Spark proofs matching `condition` (`$1` = `value`), oldest first. */
  async #sparkProofs(condition: string, value: string): Promise<ShopSparkProof[]> {
    const rows = await this.#tx.query<SparkProofSqlRow>(
      `SELECT ${SPARK_PROOF_COLUMNS} FROM shop_spark_proof WHERE ${condition} ORDER BY created_at, id`,
      [value],
    );
    return rows.map(mapSparkProof);
  }

  /** The payment's Spark proofs, oldest first. */
  sparkProofsOf(paymentId: string): Promise<ShopSparkProof[]> {
    return this.#sparkProofs('payment_id = $1', paymentId);
  }

  /** The transfer's Spark proofs, oldest first. */
  sparkProofsFor(transferId: string): Promise<ShopSparkProof[]> {
    return this.#sparkProofs('transfer_id = $1', transferId);
  }

  /** `UPDATE … RETURNING` under a savepoint. */
  async updateSparkProof(
    id: string,
    patch: ShopSparkProofPatch,
  ): Promise<ShopSparkProof | null | 'conflict'> {
    const params: unknown[] = [id];
    const sets = setList(SPARK_PROOF_PATCH_COLUMNS, patch, params);
    const rows = await this.#guard(() =>
      this.#tx.query<SparkProofSqlRow>(
        `UPDATE shop_spark_proof SET ${sets} WHERE id = $1 RETURNING ${SPARK_PROOF_COLUMNS}`,
        params,
      ),
    );
    if (rows === CONFLICT) {
      return 'conflict';
    }
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    const proof = mapSparkProof(row);
    if (proof.resolvedAt !== null) {
      this.changed.add(proof.paymentId);
    }
    return proof;
  }

  /** Due Spark proofs by `next_try_at`, then `id`. */
  async dueSparkProofs(nowMs: number, limit: number): Promise<ShopSparkProof[]> {
    const rows = await this.#tx.query<SparkProofSqlRow>(
      `SELECT ${SPARK_PROOF_COLUMNS} FROM shop_spark_proof
WHERE next_try_at <= $1
ORDER BY next_try_at, id
LIMIT $2`,
      [new Date(nowMs).toISOString(), limit],
    );
    return rows.map(mapSparkProof);
  }

  /** `INSERT … ON CONFLICT DO NOTHING RETURNING id`. */
  async insertSecondReceipt(row: ShopSecondReceipt): Promise<boolean> {
    const rows = await this.#tx.query<{ id: string }>(
      `INSERT INTO shop_second_receipt (${SECOND_RECEIPT_COLUMNS})
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT DO NOTHING
RETURNING id`,
      [row.id, row.paymentId, row.kind, row.ref, row.amountSats, row.createdAt].map(bind),
    );
    return rows.length > 0;
  }

  /** The payment's second receipts, oldest first. */
  async secondReceiptsOf(paymentId: string): Promise<ShopSecondReceipt[]> {
    const rows = await this.#tx.query<SecondReceiptSqlRow>(
      `SELECT ${SECOND_RECEIPT_COLUMNS} FROM shop_second_receipt WHERE payment_id = $1
ORDER BY created_at, id`,
      [paymentId],
    );
    return rows.map(mapSecondReceipt);
  }
}

/**
 * Durable {@link ShopPaymentStore} on Postgres. Each transaction is one
 * `MergeDb.begin` (a reserved connection); every {@link ShopTx} call runs on
 * it, charge calls through a `PostgresPosStore` bound to the same
 * connection. Inserts that may lose a unique race use
 * `ON CONFLICT … DO NOTHING`, and `updateProof` and `insertCharge` run under
 * a savepoint, so a lost race never aborts the transaction.
 */
export class PostgresShopPaymentStore implements ShopPaymentStore {
  readonly signal = new ShopSignal();
  readonly #db: MergeDb;

  /**
   * Bind the store to the transaction port; each call runs on a `MergeDb`
   * transaction, not on the boot SQL client.
   *
   * @param _sql - The boot's SQL client (already migrated); every statement
   *   runs on `db` transactions instead.
   * @param db - Transaction port (`createBunDatabase(...).mergeDb`).
   */
  constructor(_sql: SqlClient, db: MergeDb) {
    this.#db = db;
  }

  /**
   * Run `run` in one Postgres transaction. Its last statement tells the
   * changed payments to every container; Postgres sends that with the commit.
   *
   * @param run - Callback receiving the transaction.
   * @returns The callback result; a rejection rolls the transaction back.
   */
  async transaction<T>(run: (tx: ShopTx) => Promise<T>): Promise<T> {
    let changed: ReadonlySet<string> = new Set();
    const result = await this.#db.begin(async (tx) => {
      const shopTx = new PostgresShopTx(tx);
      changed = shopTx.changed;
      const value = await run(shopTx);
      for (const payload of ShopSignal.payloads(changed)) {
        await tx.query('SELECT pg_notify($1, $2)', [SHOP_CHANGE_CHANNEL, payload]);
      }
      return value;
    });
    this.signal.raise(changed);
    return result;
  }
}
