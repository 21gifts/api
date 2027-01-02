/** Persistence for server-verified Spark wallet transfers. */

import type { SqlClient } from '@/lib/auth/sql';
import { utcDayKey } from '@/lib/funding';
import { postgresTextArrayLiteral } from '@/lib/postgres-text-array';
import type { WalletPaymentRecord, WalletStore } from '@/lib/wallet-store';

/** Direction as seen from the wallet that granted the viewer key. */
export type WalletTransferDirection = 'in' | 'out';

/** Stable transfer kinds stored independently of SDK enum numbers. */
export type WalletTransferType =
  | 'preimage_swap'
  | 'cooperative_exit'
  | 'transfer'
  | 'utxo_swap'
  | 'primary_swap_v3'
  | 'counter_swap_v3'
  | 'swap'
  | 'counter_swap'
  | 'unrecognized';

/** Stable transfer status stored independently of SDK enum numbers. */
export type WalletTransferStatus = 'pending' | 'completed' | 'cancelled' | 'expired' | 'returned';

/** Stable token-transaction status stored independently of SDK enum numbers. */
export type WalletTokenTransactionStatus =
  'started' | 'signed' | 'revealed' | 'finalized' | 'cancelled' | 'unknown';

/** One current or previous wallet to read through the deployment viewer. */
export interface WalletTransferWallet {
  accountId: string;
  sparkPubkey: string;
  sparkAddress: string;
  /**
   * `true` for a previous wallet (`previous_wallet`). The worker reads it
   * with the viewer the previous-wallet reader chooses (the retired viewers
   * KEK rotation kept, then the current one). While retired viewers exist, a
   * current wallet goes through the same reader with the current viewer
   * probed first; without them it uses the current viewer only.
   */
  previous?: boolean;
  /**
   * When a previous wallet was replaced (`previous_wallet.replaced_at`). The
   * previous-wallet reader tries the viewer that was current at that time
   * first. Absent on current wallets.
   */
  replacedAt?: Date;
  /**
   * When a current wallet became the account's current wallet:
   * `account.spark_pubkey_current_since`, set on verification and on a
   * recovery commit (a recovery keeps the verification time but replaces the
   * wallet). A member can drop a `previous_wallet` row, so the recovery time
   * is not read from there; only a row the boot backfill has not filled yet
   * falls back to the later of `spark_pubkey_verified_at` and the newest
   * `previous_wallet.replaced_at`. While retired viewers exist
   * the worker reads every current wallet through the reader; when no viewer
   * returns data, a wallet that became current after the newest retirement
   * is read with the current viewer and its 0 is stored. Absent on previous
   * wallets.
   */
  verifiedAt?: Date;
}

/** One normalized operator transfer observation. */
export interface WalletTransferRecord {
  accountId: string;
  walletPubkey: string;
  transferId: string;
  direction: WalletTransferDirection;
  type: WalletTransferType;
  status: WalletTransferStatus;
  amountSats: number;
  counterpartyPubkey: string;
  counterpartyPubkeys: string[];
  sparkInvoice: string | null;
  transferCreatedAt: Date | null;
  transferUpdatedAt: Date | null;
  seenAt: Date;
}

/** Allow-listed non-secret facts from one viewer-sourced Spark token transaction. */
export interface WalletTokenTransactionRecord {
  accountId: string;
  walletPubkey: string;
  transactionHash: string;
  tokenIdentifier: string | null;
  direction: WalletTransferDirection;
  amount: string;
  counterpartyPubkeys: string[];
  inputCount: number;
  resolvedInputCount: number;
  sparkInvoices: string[];
  type: 'create' | 'mint' | 'transfer' | 'unknown';
  status: WalletTokenTransactionStatus;
  transactionCreatedAt: Date | null;
  transactionExpiryAt: Date | null;
  seenAt: Date;
}

/** Cursor facts used for overlap and pending re-reads. */
export interface WalletTransferSyncState {
  newestCreatedAt: Date | null;
  oldestPendingCreatedAt: Date | null;
  pendingWithoutCreatedAt: boolean;
  newestTokenCreatedAt?: Date | null;
  oldestPendingTokenCreatedAt?: Date | null;
  pendingTokenWithoutCreatedAt?: boolean;
  lastFullSyncAt: Date | null;
}

/** Result of one durable transfer upsert. */
export interface WalletTransferUpsertResult {
  inserted: boolean;
  updated: boolean;
  shopPaymentBecameCompleted: boolean;
}

/** Persistence port used by the viewer worker and payout gate. */
export interface WalletTransferStore {
  listWallets(): Promise<WalletTransferWallet[]>;
  syncState(accountId: string, walletPubkey: string): Promise<WalletTransferSyncState>;
  upsertTransfer(row: WalletTransferRecord): Promise<WalletTransferUpsertResult>;
  upsertTokenTransaction(row: WalletTokenTransactionRecord): Promise<void>;
  markFullSync(accountId: string, walletPubkey: string, syncedAt: Date): Promise<void>;
  /**
   * Sum the member's qualifying shop payments in an inclusive UTC-day window.
   *
   * A payment is outgoing, `completed`, of type `transfer`, and its day
   * (`COALESCE(transfer_updated_at, transfer_created_at)`) is inside the
   * window. One of its counterparty keys resolves to another account with a
   * live top-level `#21GiftsShop` note. Each transfer is counted once, even
   * when several keys resolve to shops or a shop has several notes.
   *
   * @param accountId - Paying member account id.
   * @param fromUtcDay - First UTC day (`YYYY-MM-DD`, inclusive).
   * @param toUtcDay - Last UTC day (`YYYY-MM-DD`, inclusive).
   * @returns The summed `amount_sats`, or 0 when none qualify.
   */
  shopPaymentSats(accountId: string, fromUtcDay: string, toUtcDay: string): Promise<number>;
  /**
   * Sum the member's shop payments that are sent but not completed: the rows
   * of {@link WalletTransferStore.shopPaymentSats} with status `pending`
   * instead of `completed`. A transfer stays `pending` until the shop's wallet
   * claims it. It never counts toward a minimum.
   *
   * @param accountId - Paying member account id.
   * @param fromUtcDay - First UTC day (`YYYY-MM-DD`, inclusive).
   * @param toUtcDay - Last UTC day (`YYYY-MM-DD`, inclusive).
   * @returns The summed `amount_sats`, or 0 when none qualify.
   */
  shopPaymentPendingSats(accountId: string, fromUtcDay: string, toUtcDay: string): Promise<number>;
  /**
   * Whether the member made at least `minSats` of qualifying shop payments in
   * the window of {@link WalletTransferStore.shopPaymentSats}.
   *
   * @param accountId - Paying member account id.
   * @param fromUtcDay - First UTC day (`YYYY-MM-DD`, inclusive).
   * @param toUtcDay - Last UTC day (`YYYY-MM-DD`, inclusive).
   * @param minSats - Inclusive minimum in whole sats (default 1).
   * @returns `true` when the summed qualifying sats reach the minimum.
   */
  hasShopPayment(
    accountId: string,
    fromUtcDay: string,
    toUtcDay: string,
    minSats?: number,
  ): Promise<boolean>;
}

/** Read port of the counterparty lookup over server-observed transfers. */
export interface ObservedCounterpartyStore {
  /**
   * Name the other account of the caller's completed, server-observed transfers of type
   * `transfer`; other Spark operator types never name anyone.
   *
   * @param accountId - Caller account id.
   * @param keys - Transfer ids (the reported payment ids) and directions.
   * @returns Sorted distinct counterparty account ids keyed by transfer id; absent ids have none.
   * @throws Propagates storage failures.
   */
  findObservedCounterparties(
    accountId: string,
    keys: readonly { id: string; direction: WalletTransferDirection }[],
  ): Promise<Map<string, string[]>>;
}

/** One completed payment of a wallet that the server saw at the source and the wallet has not reported. */
export interface ObservedPayment {
  /** Spark transfer id, the payment id the wallet will report. */
  id: string;
  direction: WalletTransferDirection;
  /** Amount in whole sats, as the server observed it. */
  amountSats: number;
  /** Operator creation time in whole seconds, the precision of a wallet report. */
  paidAt: Date;
  sparkInvoice: string | null;
}

/** One completed payment of a wallet: a reported one, or an observed one that names nobody. */
export type CompletedPayment = Pick<
  WalletPaymentRecord,
  | 'paymentId'
  | 'direction'
  | 'amountSats'
  | 'paidAt'
  | 'category'
  | 'counterpartyAccountId'
  | 'paymentHash'
  | 'invoice'
>;

/** Part of the payments to read, newest first. */
export interface ObservedPaymentWindow {
  /** Only rows strictly after this keyset position. */
  after?: { paidAt: Date; paymentId: string } | undefined;
  /** Only rows created at exactly this time. */
  paidAt?: Date | undefined;
  /** Only the row of this payment. */
  paymentId?: string | undefined;
}

/** Read port over completed payments the source knows and no wallet report brought yet. */
export interface ObservedPaymentStore {
  /**
   * List completed payments of one wallet without a completed report of the
   * account for the same id and direction, by creation time then id, newest
   * first. Plain Spark transfers count in both directions, Lightning only
   * incoming: the leaves of an outgoing Lightning payment include its fee, and
   * only the wallet that sent it knows the paid amount. Other operator types
   * are no payments.
   *
   * @param accountId - Account of the wallet.
   * @param walletPubkey - Wallet identity key.
   * @param limit - Maximum rows.
   * @param window - Optional bounds.
   * @returns Caller-owned rows.
   * @throws Propagates storage failures.
   */
  listObservedPayments(
    accountId: string,
    walletPubkey: string,
    limit: number,
    window?: ObservedPaymentWindow,
  ): Promise<ObservedPayment[]>;
  /**
   * List the completed payments of one wallet, newest first: every completed
   * report of the account, and the rows of `listObservedPayments`. Both come
   * from one state of the store, so a report stored or changed meanwhile
   * neither hides a payment nor shortens the page.
   *
   * @param accountId - Account of the wallet.
   * @param walletPubkey - Wallet identity key.
   * @param limit - Maximum rows of both kinds together.
   * @param window - Optional bounds.
   * @returns Caller-owned rows; an observed one has the category `unknown`, no counterparty and no hash.
   * @throws Propagates storage failures.
   */
  listCompletedPayments(
    accountId: string,
    walletPubkey: string,
    limit: number,
    window?: Omit<ObservedPaymentWindow, 'paymentId'>,
  ): Promise<CompletedPayment[]>;
}

/** How a till receipt reached the wallet: over Lightning through the SSP, or as a plain Spark transfer. */
export type TillReceiptKind = 'lightning' | 'spark';

/** One completed incoming payment of a till's wallet that settled none of its till charges. */
export interface TillReceipt {
  /** Spark transfer id, the payment id the shop's own wallet shows. */
  id: string;
  /** Received amount in whole sats, as the server observed it. */
  amountSats: number;
  /** Operator creation time of the transfer. */
  receivedAt: Date;
  /** `lightning` for a `preimage_swap`, `spark` for a `transfer`. */
  kind: TillReceiptKind;
}

/** Bounds of one till receipt read. */
export interface TillReceiptQuery {
  /** Signed-in account; only its own wallets are read. */
  accountId: string;
  /** Oldest transfer creation time listed (epoch ms). */
  sinceMs: number;
  /** Clock (epoch ms); the end of an open charge's lifetime. */
  nowMs: number;
  /** Allowed difference between the Spark operator clock and this server's clock (ms). */
  clockAllowanceMs: number;
  /** Most receipts returned, newest first. */
  limit: number;
}

/** A till charge as the in-memory till receipt read sees it. */
export interface TillReceiptCharge {
  status: 'pending' | 'paid' | 'cancelled' | 'expired';
  sparkInvoice: string | null;
  paidAt: Date | null;
  /** BOLT11 payment hashes handed out for the charge, with their issue time. */
  invoices: readonly { paymentHash: string; createdAt: Date }[];
}

/** Collaborator data of the in-memory till receipt read (the SQL adapter joins the tables). */
export interface TillReceiptContext {
  /** Current and previous wallet keys of the account (the wallets of its own rows count too). */
  ownWalletKeys: readonly string[];
  /** The account's till charges. */
  charges: readonly TillReceiptCharge[];
  /** The account's own wallet report rows (`wallet_payment`). */
  reports: readonly {
    paymentId: string;
    direction: WalletTransferDirection;
    paymentHash: string | null;
  }[];
}

/** Read port of the till: payments a shop received without a till charge. */
export interface TillReceiptStore {
  /**
   * List the account's completed incoming Lightning receipts and plain Spark
   * transfers created from `sinceMs` to `nowMs` plus the clock allowance that
   * settled none of its open till charges or charges paid since `sinceMs`
   * minus the clock allowance (a payment in the window cannot have settled a
   * charge paid before it), newest first.
   * Moves between the account's own wallets are left out: its current and
   * previous wallets and every wallet whose transfers it holds (an account
   * merge moves the merged account's transfers, not its wallet rows).
   * A Spark payment settled a charge when its Spark invoice is the charge's. A
   * Lightning receipt settled a charge when the account's own wallet report of
   * that transfer id carries a payment hash recorded for the charge; while that
   * report is missing, a Lightning receipt is withheld when it falls inside the
   * lifetime of an open or paid charge with BOLT11 invoices whose settling
   * payment is not known yet.
   *
   * @param query - Account, window, clock, clock allowance, and limit.
   * @returns At most `query.limit` receipts.
   * @throws Propagates storage failures.
   */
  listTillReceipts(query: TillReceiptQuery): Promise<TillReceipt[]>;
}

const NO_TILL_CONTEXT: TillReceiptContext = { ownWalletKeys: [], charges: [], reports: [] };

function lowerOrNull(value: string | null): string | null {
  return value === null ? null : value.trim().toLowerCase();
}

/**
 * The till receipt rule over plain data; the SQL adapter states the same rule in one query.
 *
 * @param rows - The account's stored transfer rows.
 * @param context - Own wallet keys, till charges, and wallet report rows.
 * @param query - Window, clock, clock allowance, and limit.
 * @returns Receipts newest first, one per transfer id.
 */
function selectTillReceipts(
  rows: readonly WalletTransferRecord[],
  context: TillReceiptContext,
  query: TillReceiptQuery,
): TillReceipt[] {
  const live = context.charges.filter(
    (charge) =>
      charge.status === 'pending' ||
      (charge.status === 'paid' &&
        charge.paidAt !== null &&
        charge.paidAt.getTime() >= query.sinceMs - query.clockAllowanceMs),
  );
  const reported = new Map<string, string>();
  for (const report of context.reports) {
    const hash = lowerOrNull(report.paymentHash);
    if (report.direction === 'in' && hash !== null) reported.set(report.paymentId, hash);
  }
  const reportedHashes = new Set(reported.values());
  const observedInvoices = new Set(
    rows
      .filter(
        (row) =>
          row.accountId === query.accountId && row.direction === 'in' && row.status === 'completed',
      )
      .map((row) => lowerOrNull(row.sparkInvoice))
      .filter((invoice): invoice is string => invoice !== null),
  );
  const settles = (row: WalletTransferRecord, charge: TillReceiptCharge): boolean => {
    const invoice = lowerOrNull(row.sparkInvoice);
    const hash = reported.get(row.transferId);
    return (
      (invoice !== null && invoice === lowerOrNull(charge.sparkInvoice)) ||
      (hash !== undefined && charge.invoices.some((entry) => entry.paymentHash === hash))
    );
  };
  const unsettled = live.filter((charge) => {
    const invoice = lowerOrNull(charge.sparkInvoice);
    return (
      charge.invoices.length > 0 &&
      !(invoice !== null && observedInvoices.has(invoice)) &&
      !charge.invoices.some((entry) => reportedHashes.has(entry.paymentHash))
    );
  });
  // Every wallet whose transfers the account holds is its own, also a wallet an account merge moved in.
  const ownKeys = new Set([
    ...context.ownWalletKeys,
    ...rows.filter((row) => row.accountId === query.accountId).map((row) => row.walletPubkey),
  ]);
  const byId = new Map<string, TillReceipt>();
  // A row that is not a payment from someone else, settled a charge, or is withheld marks its
  // whole transfer id; only transfer ids without such a row are listed.
  const excluded = new Set<string>();
  for (const row of rows) {
    const created = row.transferCreatedAt?.getTime();
    if (
      row.accountId !== query.accountId ||
      row.direction !== 'in' ||
      row.status !== 'completed' ||
      (row.type !== 'preimage_swap' && row.type !== 'transfer') ||
      created === undefined ||
      created < query.sinceMs ||
      created > query.nowMs + query.clockAllowanceMs
    ) {
      continue;
    }
    if (
      row.counterpartyPubkeys.some((key) => ownKeys.has(key)) ||
      live.some((charge) => settles(row, charge)) ||
      (row.type === 'preimage_swap' &&
        !reported.has(row.transferId) &&
        unsettled.some((charge) => {
          const first = Math.min(...charge.invoices.map((entry) => entry.createdAt.getTime()));
          const end = charge.paidAt?.getTime() ?? query.nowMs;
          return (
            created >= first - query.clockAllowanceMs && created <= end + query.clockAllowanceMs
          );
        }))
    ) {
      excluded.add(row.transferId);
      continue;
    }
    const seen = byId.get(row.transferId);
    byId.set(row.transferId, {
      id: row.transferId,
      amountSats: (seen?.amountSats ?? 0) + row.amountSats,
      receivedAt: new Date(Math.min(created, seen?.receivedAt.getTime() ?? created)),
      // One entry per transfer id: Lightning when any of its rows is a Lightning receipt.
      kind: row.type === 'preimage_swap' || seen?.kind === 'lightning' ? 'lightning' : 'spark',
    });
  }
  return [...byId.values()]
    .filter((receipt) => !excluded.has(receipt.id))
    .sort(
      (left, right) =>
        right.receivedAt.getTime() - left.receivedAt.getTime() ||
        Number(left.id < right.id) - Number(left.id > right.id),
    )
    .slice(0, query.limit);
}

/**
 * Order of a payment list: by time then id in byte order (`COLLATE "C"`), newest first.
 *
 * @param left - One payment.
 * @param right - Another payment.
 * @returns Below 0 when `left` stands first, above 0 when `right` does, 0 for the same position.
 */
export function newestFirst(
  left: { paidAt: Date; id: string },
  right: { paidAt: Date; id: string },
): number {
  return (
    right.paidAt.getTime() - left.paidAt.getTime() ||
    Buffer.compare(Buffer.from(right.id, 'utf8'), Buffer.from(left.id, 'utf8'))
  );
}

function dateCopy(value: Date | null): Date | null {
  return value === null ? null : new Date(value.getTime());
}

function copyRecord(row: WalletTransferRecord): WalletTransferRecord {
  return {
    ...row,
    counterpartyPubkeys: [...row.counterpartyPubkeys],
    transferCreatedAt: dateCopy(row.transferCreatedAt),
    transferUpdatedAt: dateCopy(row.transferUpdatedAt),
    seenAt: new Date(row.seenAt.getTime()),
  };
}

function substantiveEqual(left: WalletTransferRecord, right: WalletTransferRecord): boolean {
  return (
    left.walletPubkey === right.walletPubkey &&
    left.direction === right.direction &&
    left.type === right.type &&
    left.status === right.status &&
    left.amountSats === right.amountSats &&
    left.counterpartyPubkey === right.counterpartyPubkey &&
    left.counterpartyPubkeys.length === right.counterpartyPubkeys.length &&
    left.counterpartyPubkeys.every((key, index) => key === right.counterpartyPubkeys[index]) &&
    left.sparkInvoice === right.sparkInvoice &&
    left.transferCreatedAt?.getTime() === right.transferCreatedAt?.getTime() &&
    left.transferUpdatedAt?.getTime() === right.transferUpdatedAt?.getTime()
  );
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Whether two token rows hold the same stored facts (every field except `seenAt`). */
function tokenFactsEqual(
  left: WalletTokenTransactionRecord,
  right: WalletTokenTransactionRecord,
): boolean {
  return (
    left.tokenIdentifier === right.tokenIdentifier &&
    left.direction === right.direction &&
    left.amount === right.amount &&
    sameStrings(left.counterpartyPubkeys, right.counterpartyPubkeys) &&
    left.inputCount === right.inputCount &&
    left.resolvedInputCount === right.resolvedInputCount &&
    sameStrings(left.sparkInvoices, right.sparkInvoices) &&
    left.type === right.type &&
    left.status === right.status &&
    left.transactionCreatedAt?.getTime() === right.transactionCreatedAt?.getTime() &&
    left.transactionExpiryAt?.getTime() === right.transactionExpiryAt?.getTime()
  );
}

function dayOf(row: WalletTransferRecord): string | null {
  const at = row.transferUpdatedAt ?? row.transferCreatedAt;
  return at === null ? null : utcDayKey(at.getTime());
}

function transferObservationIsOlder(
  incoming: WalletTransferRecord,
  current: WalletTransferRecord,
): boolean {
  return (
    incoming.transferUpdatedAt !== null &&
    current.transferUpdatedAt !== null &&
    incoming.transferUpdatedAt.getTime() < current.transferUpdatedAt.getTime()
  );
}

/** Process-local adapter used by database-free boots and tests. */
export class InMemoryWalletTransferStore
  implements WalletTransferStore, ObservedCounterpartyStore, ObservedPaymentStore, TillReceiptStore
{
  readonly #rows = new Map<string, WalletTransferRecord>();
  readonly #tokens = new Map<string, WalletTokenTransactionRecord>();
  readonly #fullSyncAt = new Map<string, Date>();
  readonly #wallets: WalletTransferWallet[];
  readonly #verifiedAccountForPubkey: (pubkey: string) => Promise<string | null>;
  readonly #previousAccountForPubkey: (pubkey: string) => Promise<string | null>;
  readonly #isShop: (accountId: string) => Promise<boolean>;
  readonly #tillContext: (accountId: string) => Promise<TillReceiptContext>;
  readonly #completedReports: WalletStore['findCompletedPayments'];
  readonly #reportedPayments: WalletStore['listPayments'];

  /**
   * Create an in-memory transfer store.
   *
   * @param options - Optional wallets, verified-current and previous-key resolvers,
   *   shop predicate, till receipt context (default: no own keys, charges, or reports), and
   *   the lookup and the list of completed wallet reports (default: none).
   */
  constructor(
    options: {
      wallets?: readonly WalletTransferWallet[];
      verifiedAccountForPubkey?: (pubkey: string) => Promise<string | null>;
      previousAccountForPubkey?: (pubkey: string) => Promise<string | null>;
      isShop?: (accountId: string) => Promise<boolean>;
      tillContext?: (accountId: string) => Promise<TillReceiptContext>;
      completedReports?: WalletStore['findCompletedPayments'];
      reportedPayments?: WalletStore['listPayments'];
    } = {},
  ) {
    this.#wallets = (options.wallets ?? []).map((wallet) => ({ ...wallet }));
    this.#verifiedAccountForPubkey =
      options.verifiedAccountForPubkey ?? (() => Promise.resolve(null));
    this.#previousAccountForPubkey =
      options.previousAccountForPubkey ?? (() => Promise.resolve(null));
    this.#isShop = options.isShop ?? (() => Promise.resolve(false));
    this.#tillContext = options.tillContext ?? (() => Promise.resolve(NO_TILL_CONTEXT));
    this.#completedReports = options.completedReports ?? (() => Promise.resolve(new Set()));
    this.#reportedPayments = options.reportedPayments ?? (() => Promise.resolve([]));
  }

  listWallets(): Promise<WalletTransferWallet[]> {
    return Promise.resolve(this.#wallets.map((wallet) => ({ ...wallet })));
  }

  syncState(accountId: string, walletPubkey: string): Promise<WalletTransferSyncState> {
    const rows = [...this.#rows.values()].filter(
      (row) => row.accountId === accountId && row.walletPubkey === walletPubkey,
    );
    const created = rows
      .map((row) => row.transferCreatedAt)
      .filter((value): value is Date => value !== null)
      .map((value) => value.getTime());
    const pending = rows
      .filter((row) => row.status === 'pending')
      .map((row) => row.transferCreatedAt)
      .filter((value): value is Date => value !== null)
      .map((value) => value.getTime());
    const tokens = [...this.#tokens.values()].filter(
      (row) => row.accountId === accountId && row.walletPubkey === walletPubkey,
    );
    const tokenCreated = tokens
      .map((row) => row.transactionCreatedAt)
      .filter((value): value is Date => value !== null)
      .map((value) => value.getTime());
    const pendingTokenCreated = tokens
      .filter(
        (row) =>
          (row.status !== 'finalized' && row.status !== 'cancelled') ||
          row.resolvedInputCount < row.inputCount,
      )
      .map((row) => row.transactionCreatedAt)
      .filter((value): value is Date => value !== null)
      .map((value) => value.getTime());
    return Promise.resolve({
      newestCreatedAt: created.length === 0 ? null : new Date(Math.max(...created)),
      oldestPendingCreatedAt: pending.length === 0 ? null : new Date(Math.min(...pending)),
      pendingWithoutCreatedAt: rows.some(
        (row) => row.status === 'pending' && row.transferCreatedAt === null,
      ),
      newestTokenCreatedAt: tokenCreated.length === 0 ? null : new Date(Math.max(...tokenCreated)),
      oldestPendingTokenCreatedAt:
        pendingTokenCreated.length === 0 ? null : new Date(Math.min(...pendingTokenCreated)),
      pendingTokenWithoutCreatedAt: tokens.some(
        (row) =>
          ((row.status !== 'finalized' && row.status !== 'cancelled') ||
            row.resolvedInputCount < row.inputCount) &&
          row.transactionCreatedAt === null,
      ),
      lastFullSyncAt: dateCopy(this.#fullSyncAt.get(`${accountId}\u0000${walletPubkey}`) ?? null),
    });
  }

  async upsertTransfer(row: WalletTransferRecord): Promise<WalletTransferUpsertResult> {
    const key = `${row.accountId}\u0000${row.walletPubkey}\u0000${row.transferId}`;
    const existing = this.#rows.get(key);
    // A wallet change inserts a distinct composite-key row, but it also changes
    // a stored field of the account's observed transfer.
    const comparable =
      existing ??
      [...this.#rows.values()].find(
        (candidate) =>
          candidate.accountId === row.accountId && candidate.transferId === row.transferId,
      );
    if (existing !== undefined && transferObservationIsOlder(row, existing)) {
      return {
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      };
    }
    const counterparties = await Promise.all(
      row.counterpartyPubkeys.map((key) => this.#accountForPubkey(key)),
    );
    const existingCounterparties =
      existing === undefined
        ? []
        : await Promise.all(existing.counterpartyPubkeys.map((key) => this.#accountForPubkey(key)));
    const wasShop =
      existing !== undefined &&
      existing.status === 'completed' &&
      existing.direction === 'out' &&
      existing.type === 'transfer' &&
      (await hasExternalShop(existingCounterparties, existing.accountId, this.#isShop));
    const next = copyRecord(row);
    if (existing !== undefined && row.transferUpdatedAt === null) {
      next.transferUpdatedAt = dateCopy(existing.transferUpdatedAt);
      if (row.status === 'pending' && existing.status !== 'pending') {
        next.status = existing.status;
      }
    }
    if (existing !== undefined && next.seenAt.getTime() < existing.seenAt.getTime()) {
      next.seenAt = new Date(existing.seenAt.getTime());
    }
    // Like the SQL guard: a re-read that changes no stored fact keeps the row and its seen time.
    if (existing === undefined || !substantiveEqual(existing, next)) {
      this.#rows.set(key, next);
    }
    const isShop =
      next.status === 'completed' &&
      next.direction === 'out' &&
      next.type === 'transfer' &&
      (await hasExternalShop(counterparties, next.accountId, this.#isShop));
    return {
      inserted: existing === undefined,
      updated: comparable !== undefined && !substantiveEqual(comparable, next),
      shopPaymentBecameCompleted: isShop && !wasShop,
    };
  }

  upsertTokenTransaction(row: WalletTokenTransactionRecord): Promise<void> {
    const key = `${row.accountId}\u0000${row.walletPubkey}\u0000${row.transactionHash}`;
    const existing = this.#tokens.get(key);
    // Like the SQL guard: an observation older than the stored seen time is ignored.
    if (existing !== undefined && row.seenAt.getTime() < existing.seenAt.getTime()) {
      return Promise.resolve();
    }
    const next = {
      ...row,
      transactionCreatedAt: dateCopy(row.transactionCreatedAt),
      transactionExpiryAt: dateCopy(row.transactionExpiryAt),
      counterpartyPubkeys: [...row.counterpartyPubkeys],
      sparkInvoices: [...row.sparkInvoices],
      seenAt: new Date(row.seenAt.getTime()),
    };
    if (existing !== undefined && row.resolvedInputCount < existing.resolvedInputCount) {
      next.direction = existing.direction;
      next.amount = existing.amount;
      next.counterpartyPubkeys = [...existing.counterpartyPubkeys];
      next.inputCount = existing.inputCount;
      next.resolvedInputCount = existing.resolvedInputCount;
    }
    // Like the SQL guard: a re-read that changes no stored fact keeps the row and its seen time.
    if (existing === undefined || !tokenFactsEqual(existing, next)) {
      this.#tokens.set(key, next);
    }
    return Promise.resolve();
  }

  markFullSync(accountId: string, walletPubkey: string, syncedAt: Date): Promise<void> {
    this.#fullSyncAt.set(`${accountId}\u0000${walletPubkey}`, new Date(syncedAt.getTime()));
    return Promise.resolve();
  }

  shopPaymentSats(accountId: string, fromUtcDay: string, toUtcDay: string): Promise<number> {
    return this.#shopSats('completed', accountId, fromUtcDay, toUtcDay);
  }

  shopPaymentPendingSats(accountId: string, fromUtcDay: string, toUtcDay: string): Promise<number> {
    return this.#shopSats('pending', accountId, fromUtcDay, toUtcDay);
  }

  /** Sum the member's outgoing shop transfers of one status in an inclusive UTC-day window. */
  async #shopSats(
    status: WalletTransferStatus,
    accountId: string,
    fromUtcDay: string,
    toUtcDay: string,
  ): Promise<number> {
    let total = 0;
    for (const row of this.#rows.values()) {
      if (
        row.accountId !== accountId ||
        row.direction !== 'out' ||
        row.status !== status ||
        row.type !== 'transfer'
      ) {
        continue;
      }
      const day = dayOf(row);
      const counterparties = await Promise.all(
        row.counterpartyPubkeys.map((key) => this.#accountForPubkey(key)),
      );
      if (
        day !== null &&
        day >= fromUtcDay &&
        day <= toUtcDay &&
        (await hasExternalShop(counterparties, accountId, this.#isShop))
      ) {
        total += row.amountSats;
      }
    }
    return total;
  }

  async hasShopPayment(
    accountId: string,
    fromUtcDay: string,
    toUtcDay: string,
    minSats = 1,
  ): Promise<boolean> {
    return (await this.shopPaymentSats(accountId, fromUtcDay, toUtcDay)) >= minSats;
  }

  async findObservedCounterparties(
    accountId: string,
    keys: readonly { id: string; direction: WalletTransferDirection }[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    for (const key of keys) {
      const accounts = new Set<string>();
      for (const row of this.#rows.values()) {
        if (!isObservedCounterpartyRow(row, accountId, key)) continue;
        const counterparty = await this.#accountForPubkey(row.counterpartyPubkey);
        if (counterparty !== null && counterparty !== accountId) accounts.add(counterparty);
      }
      if (accounts.size > 0) result.set(key.id, [...accounts].sort());
    }
    return result;
  }

  async listObservedPayments(
    accountId: string,
    walletPubkey: string,
    limit: number,
    window: ObservedPaymentWindow = {},
  ): Promise<ObservedPayment[]> {
    const payments = this.#completedTransfers(accountId, walletPubkey, window);
    const reported = await this.#completedReports(accountId, payments);
    return payments
      .filter((payment) => !reported.has(payment.id))
      .sort(newestFirst)
      .slice(0, limit);
  }

  async listCompletedPayments(
    accountId: string,
    walletPubkey: string,
    limit: number,
    window: Omit<ObservedPaymentWindow, 'paymentId'> = {},
  ): Promise<CompletedPayment[]> {
    const payments = this.#completedTransfers(accountId, walletPubkey, window);
    // Both reads start in the same tick as the one above, so all three see one state.
    const [reportedIds, reports] = await Promise.all([
      this.#completedReports(accountId, payments),
      this.#reportedPayments(accountId, limit, window.after, {
        status: 'completed',
        ...(window.paidAt === undefined ? {} : { paidAt: window.paidAt }),
      }),
    ]);
    const observed = payments
      .filter((payment) => !reportedIds.has(payment.id))
      .map(
        (payment): CompletedPayment => ({
          paymentId: payment.id,
          direction: payment.direction,
          amountSats: payment.amountSats,
          paidAt: payment.paidAt,
          category: 'unknown',
          counterpartyAccountId: null,
          paymentHash: null,
          invoice: payment.sparkInvoice,
        }),
      );
    return [...reports, ...observed]
      .sort((left, right) =>
        newestFirst(
          { paidAt: left.paidAt, id: left.paymentId },
          { paidAt: right.paidAt, id: right.paymentId },
        ),
      )
      .slice(0, limit);
  }

  /** Completed payments among the stored transfers of one wallet, reported or not, in no order. */
  #completedTransfers(
    accountId: string,
    walletPubkey: string,
    { after, paidAt, paymentId }: ObservedPaymentWindow,
  ): ObservedPayment[] {
    const payments: ObservedPayment[] = [];
    for (const row of this.#rows.values()) {
      if (
        row.accountId !== accountId ||
        row.walletPubkey !== walletPubkey ||
        row.status !== 'completed' ||
        !(row.type === 'transfer' || (row.type === 'preimage_swap' && row.direction === 'in')) ||
        row.transferCreatedAt === null
      ) {
        continue;
      }
      const at = Math.floor(row.transferCreatedAt.getTime() / 1000) * 1000;
      if (
        (paymentId !== undefined && row.transferId !== paymentId) ||
        (paidAt !== undefined && at !== paidAt.getTime()) ||
        (after !== undefined &&
          newestFirst(
            { paidAt: new Date(at), id: row.transferId },
            { paidAt: after.paidAt, id: after.paymentId },
          ) <= 0)
      ) {
        continue;
      }
      payments.push({
        id: row.transferId,
        direction: row.direction,
        amountSats: row.amountSats,
        paidAt: new Date(at),
        sparkInvoice: row.sparkInvoice,
      });
    }
    return payments;
  }

  async listTillReceipts(query: TillReceiptQuery): Promise<TillReceipt[]> {
    const context = await this.#tillContext(query.accountId);
    return selectTillReceipts([...this.#rows.values()], context, query);
  }

  async #accountForPubkey(pubkey: string): Promise<string | null> {
    return (
      (await this.#verifiedAccountForPubkey(pubkey)) ??
      (await this.#previousAccountForPubkey(pubkey))
    );
  }
}

function isObservedCounterpartyRow(
  row: WalletTransferRecord,
  accountId: string,
  key: { id: string; direction: WalletTransferDirection },
): boolean {
  return (
    row.accountId === accountId &&
    row.transferId === key.id &&
    row.direction === key.direction &&
    row.type === 'transfer' &&
    row.status === 'completed' &&
    row.counterpartyPubkeys.every((pubkey) => pubkey === row.counterpartyPubkey)
  );
}

async function hasExternalShop(
  accountIds: readonly (string | null)[],
  payerAccountId: string,
  isShop: (accountId: string) => Promise<boolean>,
): Promise<boolean> {
  for (const accountId of accountIds) {
    if (accountId !== null && accountId !== payerAccountId && (await isShop(accountId))) {
      return true;
    }
  }
  return false;
}

interface TransferSqlRow {
  wallet_pubkey: string;
  direction: WalletTransferDirection;
  type: WalletTransferType;
  status: WalletTransferStatus;
  amount_sats: number | string | bigint;
  counterparty_pubkey: string;
  counterparty_pubkeys: string[];
  counterparty_account_id: string | null;
  spark_invoice: string | null;
  transfer_created_at: Date | string | null;
  transfer_updated_at: Date | string | null;
  is_shop_payment: boolean;
}

const SHOP_EXISTS_SQL = `EXISTS (
  SELECT 1
  FROM unnest(wallet_transfer.counterparty_pubkeys) AS counterparty(pubkey)
  JOIN LATERAL (
    SELECT COALESCE(
      (SELECT id FROM account
       WHERE spark_pubkey = counterparty.pubkey AND spark_pubkey_verified_at IS NOT NULL
       ORDER BY id LIMIT 1),
      (SELECT account_id FROM previous_wallet WHERE spark_pubkey = counterparty.pubkey
       ORDER BY replaced_at DESC, account_id LIMIT 1)
    ) AS account_id
  ) AS resolved ON resolved.account_id IS NOT NULL
  JOIN message AS shop ON shop.shop_account_id = resolved.account_id
  WHERE resolved.account_id <> wallet_transfer.account_id
    AND shop.parent_id IS NULL
    AND shop.deleted_at IS NULL
    AND shop.text ~* '#21GiftsShop([^A-Za-z0-9_]|$)'
)`;

/** Stored `transfer_updated_at` after the conflict update: an observation without an operator time keeps the stored one. */
const TRANSFER_UPDATED_AT_NEXT =
  'COALESCE(EXCLUDED.transfer_updated_at, wallet_transfer.transfer_updated_at)';

/** Stored `status` after the conflict update: an observation without an operator time never turns a final status back to `pending`. */
const TRANSFER_STATUS_NEXT = `CASE
             WHEN EXCLUDED.transfer_updated_at IS NULL
              AND EXCLUDED.status = 'pending'
              AND wallet_transfer.status <> 'pending'
             THEN wallet_transfer.status
             ELSE EXCLUDED.status
           END`;

/**
 * Whether the conflict update changes any stored fact of `wallet_transfer` (every
 * column it sets except `last_seen_at`). A re-read of an unchanged transfer writes
 * nothing, so `trg_db_change` logs no row for it.
 */
const TRANSFER_VALUES_CHANGE = `(wallet_transfer.direction, wallet_transfer.type, wallet_transfer.amount_sats,
            wallet_transfer.counterparty_pubkey, wallet_transfer.counterparty_pubkeys,
            wallet_transfer.counterparty_account_id, wallet_transfer.spark_invoice,
            wallet_transfer.transfer_created_at, wallet_transfer.transfer_updated_at,
            wallet_transfer.status)
           IS DISTINCT FROM
           (EXCLUDED.direction, EXCLUDED.type, EXCLUDED.amount_sats,
            EXCLUDED.counterparty_pubkey, EXCLUDED.counterparty_pubkeys,
            EXCLUDED.counterparty_account_id, EXCLUDED.spark_invoice,
            EXCLUDED.transfer_created_at, ${TRANSFER_UPDATED_AT_NEXT},
            ${TRANSFER_STATUS_NEXT})`;

/**
 * Stored projection column of `wallet_token_transaction` after the conflict update:
 * the incoming value only from an observation that resolves at least as many inputs
 * (a row without counts takes only a fully resolved observation).
 */
function tokenProjectionNext(column: string): string {
  return `CASE
           WHEN wallet_token_transaction.resolved_input_count IS NULL
             THEN CASE WHEN EXCLUDED.resolved_input_count = EXCLUDED.input_count
                       THEN EXCLUDED.${column} ELSE wallet_token_transaction.${column} END
           WHEN EXCLUDED.resolved_input_count >= wallet_token_transaction.resolved_input_count
             THEN EXCLUDED.${column}
           ELSE wallet_token_transaction.${column}
         END`;
}

/** Stored `input_count` after the conflict update. */
const TOKEN_INPUT_COUNT_NEXT = `CASE
           WHEN wallet_token_transaction.resolved_input_count IS NULL
             THEN EXCLUDED.input_count
           WHEN EXCLUDED.resolved_input_count >= wallet_token_transaction.resolved_input_count
             THEN EXCLUDED.input_count
           ELSE wallet_token_transaction.input_count
         END`;

/** Stored `resolved_input_count` after the conflict update (never fewer resolved inputs). */
const TOKEN_RESOLVED_INPUT_COUNT_NEXT = `CASE
           WHEN wallet_token_transaction.resolved_input_count IS NULL
             THEN CASE WHEN EXCLUDED.resolved_input_count = EXCLUDED.input_count
                       THEN EXCLUDED.resolved_input_count
                       ELSE wallet_token_transaction.resolved_input_count END
           ELSE GREATEST(EXCLUDED.resolved_input_count,
                         wallet_token_transaction.resolved_input_count)
         END`;

/**
 * Whether the conflict update changes any stored fact of `wallet_token_transaction`
 * (every column it sets except `last_seen_at`). A re-read of an unchanged token
 * transaction writes nothing, so `trg_db_change` logs no row for it.
 */
const TOKEN_VALUES_CHANGE = `(wallet_token_transaction.token_identifier, wallet_token_transaction.direction,
          wallet_token_transaction.amount, wallet_token_transaction.counterparty_pubkeys,
          wallet_token_transaction.input_count, wallet_token_transaction.resolved_input_count,
          wallet_token_transaction.spark_invoices, wallet_token_transaction.type,
          wallet_token_transaction.status, wallet_token_transaction.transaction_created_at,
          wallet_token_transaction.transaction_expiry_at)
         IS DISTINCT FROM
         (EXCLUDED.token_identifier, ${tokenProjectionNext('direction')},
          ${tokenProjectionNext('amount')}, ${tokenProjectionNext('counterparty_pubkeys')},
          ${TOKEN_INPUT_COUNT_NEXT}, ${TOKEN_RESOLVED_INPUT_COUNT_NEXT},
          EXCLUDED.spark_invoices, EXCLUDED.type,
          EXCLUDED.status, EXCLUDED.transaction_created_at,
          EXCLUDED.transaction_expiry_at)`;

function sqlDate(value: Date | string | null): Date | null {
  return value === null
    ? null
    : value instanceof Date
      ? new Date(value.getTime())
      : new Date(value);
}

function recordFromSql(
  accountId: string,
  transferId: string,
  row: TransferSqlRow,
): WalletTransferRecord {
  return {
    accountId,
    walletPubkey: row.wallet_pubkey,
    transferId,
    direction: row.direction,
    type: row.type,
    status: row.status,
    amountSats: Number(row.amount_sats),
    counterpartyPubkey: row.counterparty_pubkey,
    counterpartyPubkeys: [...row.counterparty_pubkeys],
    sparkInvoice: row.spark_invoice,
    transferCreatedAt: sqlDate(row.transfer_created_at),
    transferUpdatedAt: sqlDate(row.transfer_updated_at),
    seenAt: new Date(0),
  };
}

/** Time of an observed payment, cut to whole seconds like a wallet report. */
const OBSERVED_PAID_AT = `date_trunc('second', t.transfer_created_at)`;

/** SQL of a payment window over one time and one id expression; appends its values to `params`. */
function windowSql(
  window: ObservedPaymentWindow,
  params: unknown[],
  paidAt: string,
  paymentId: string,
): string {
  let sql = '';
  if (window.after !== undefined) {
    const time = `$${params.push(window.after.paidAt)}`;
    const id = `$${params.push(window.after.paymentId)}`;
    sql += ` AND (${paidAt} < ${time} OR (${paidAt} = ${time} AND ${paymentId} COLLATE "C" < ${id}))`;
  }
  if (window.paidAt !== undefined) {
    sql += ` AND ${paidAt} = $${params.push(window.paidAt)}`;
  }
  if (window.paymentId !== undefined) {
    sql += ` AND ${paymentId} = $${params.push(window.paymentId)}`;
  }
  return sql;
}

/** Unordered SELECT of the observed payments of account `$1` and wallet `$2` without a completed report. */
function observedPaymentsSql(window: ObservedPaymentWindow, params: unknown[]): string {
  return `SELECT t.transfer_id, t.direction, t.amount_sats,
              ${OBSERVED_PAID_AT} AS paid_at, t.spark_invoice
       FROM wallet_transfer AS t
       WHERE t.account_id = $1
         AND t.wallet_pubkey = $2
         AND t.status = 'completed'
         AND (t.type = 'transfer' OR (t.type = 'preimage_swap' AND t.direction = 'in'))
         AND t.transfer_created_at IS NOT NULL${windowSql(window, params, OBSERVED_PAID_AT, 't.transfer_id')}
         AND NOT EXISTS (
           SELECT 1 FROM wallet_payment AS p
           WHERE p.account_id = t.account_id AND p.payment_id = t.transfer_id
             AND p.direction = t.direction AND p.status = 'completed'
         )`;
}

/** Durable Postgres adapter for viewer-sourced wallet transfers. */
export class PostgresWalletTransferStore
  implements WalletTransferStore, ObservedCounterpartyStore, ObservedPaymentStore, TillReceiptStore
{
  /**
   * Create a durable transfer store.
   *
   * @param sql - Migrated SQL client with transaction support for writes.
   */
  constructor(private readonly sql: SqlClient) {}

  async listWallets(): Promise<WalletTransferWallet[]> {
    const rows = await this.sql.query<
      Omit<WalletTransferWallet, 'replacedAt' | 'verifiedAt'> & {
        replacedAt: Date | string | null;
        verifiedAt: Date | string | null;
      }
    >(
      `SELECT id::text AS "accountId", spark_pubkey AS "sparkPubkey", spark_address AS "sparkAddress",
              false AS previous, NULL::timestamptz AS "replacedAt",
              COALESCE(spark_pubkey_current_since,
                       GREATEST(spark_pubkey_verified_at,
                                (SELECT max(p.replaced_at) FROM previous_wallet p WHERE p.account_id = account.id))) AS "verifiedAt"
       FROM account
       WHERE spark_address IS NOT NULL AND spark_pubkey_verified_at IS NOT NULL
       UNION ALL
       SELECT account_id::text AS "accountId", spark_pubkey AS "sparkPubkey", spark_address AS "sparkAddress",
              true AS previous, replaced_at AS "replacedAt", NULL::timestamptz AS "verifiedAt"
       FROM previous_wallet
       ORDER BY "accountId", "sparkPubkey"`,
    );
    return rows.map(({ replacedAt, verifiedAt, ...wallet }) => {
      const replaced = sqlDate(replacedAt);
      const verified = sqlDate(verifiedAt);
      return {
        ...wallet,
        ...(replaced === null ? {} : { replacedAt: replaced }),
        ...(verified === null ? {} : { verifiedAt: verified }),
      };
    });
  }

  async syncState(accountId: string, walletPubkey: string): Promise<WalletTransferSyncState> {
    const rows = await this.sql.query<{
      newest_created_at: Date | string | null;
      oldest_pending_created_at: Date | string | null;
      pending_without_created_at: boolean;
      newest_token_created_at: Date | string | null;
      oldest_pending_token_created_at: Date | string | null;
      pending_token_without_created_at: boolean;
      last_full_sync_at: Date | string | null;
    }>(
      `SELECT max(transfer_created_at) AS newest_created_at,
              min(transfer_created_at) FILTER (WHERE status = 'pending') AS oldest_pending_created_at
              , bool_or(status = 'pending' AND transfer_created_at IS NULL) AS pending_without_created_at,
              (SELECT max(transaction_created_at) FROM wallet_token_transaction
               WHERE account_id = $1 AND wallet_pubkey = $2) AS newest_token_created_at,
              (SELECT min(transaction_created_at) FROM wallet_token_transaction
               WHERE account_id = $1 AND wallet_pubkey = $2
                 AND (status NOT IN ('finalized', 'cancelled')
                      OR (input_count IS NOT NULL
                          AND (resolved_input_count IS NULL
                               OR resolved_input_count < input_count)))) AS oldest_pending_token_created_at,
              (SELECT coalesce(bool_or(transaction_created_at IS NULL), false)
               FROM wallet_token_transaction
               WHERE account_id = $1 AND wallet_pubkey = $2
                 AND (status NOT IN ('finalized', 'cancelled')
                      OR (input_count IS NOT NULL
                          AND (resolved_input_count IS NULL
                               OR resolved_input_count < input_count)))) AS pending_token_without_created_at,
              (SELECT last_full_sync_at FROM wallet_transfer_sync
               WHERE account_id = $1 AND wallet_pubkey = $2) AS last_full_sync_at
       FROM wallet_transfer WHERE account_id = $1 AND wallet_pubkey = $2`,
      [accountId, walletPubkey],
    );
    const row = rows[0];
    return {
      newestCreatedAt: sqlDate(row?.newest_created_at ?? null),
      oldestPendingCreatedAt: sqlDate(row?.oldest_pending_created_at ?? null),
      pendingWithoutCreatedAt: row?.pending_without_created_at === true,
      newestTokenCreatedAt: sqlDate(row?.newest_token_created_at ?? null),
      oldestPendingTokenCreatedAt: sqlDate(row?.oldest_pending_token_created_at ?? null),
      pendingTokenWithoutCreatedAt: row?.pending_token_without_created_at === true,
      lastFullSyncAt: sqlDate(row?.last_full_sync_at ?? null),
    };
  }

  async upsertTransfer(row: WalletTransferRecord): Promise<WalletTransferUpsertResult> {
    const transaction = this.sql.transaction;
    if (transaction === undefined) {
      throw new Error('Wallet transfer writes require a transaction');
    }
    return transaction(async (tx) => {
      const beforeRows = await tx.query<TransferSqlRow>(
        `SELECT wallet_pubkey, direction, type, status, amount_sats, counterparty_pubkey,
                counterparty_pubkeys,
                counterparty_account_id, spark_invoice, transfer_created_at, transfer_updated_at,
                (direction = 'out' AND status = 'completed' AND type = 'transfer'
                 AND ${SHOP_EXISTS_SQL}) AS is_shop_payment
         FROM wallet_transfer
         WHERE account_id = $1 AND transfer_id = $3
         ORDER BY (wallet_pubkey = $2) DESC, wallet_pubkey
         FOR UPDATE`,
        [row.accountId, row.walletPubkey, row.transferId],
      );
      await tx.execute(
        `INSERT INTO wallet_transfer
          (account_id, wallet_pubkey, transfer_id, direction, type, status, amount_sats,
           counterparty_pubkey, counterparty_pubkeys, counterparty_account_id, spark_invoice, transfer_created_at,
           transfer_updated_at, first_seen_at, last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text[],
           COALESCE(
             (SELECT id FROM account
              WHERE spark_pubkey = $8 AND spark_pubkey_verified_at IS NOT NULL
              ORDER BY id LIMIT 1),
             (SELECT account_id FROM previous_wallet WHERE spark_pubkey = $8 ORDER BY replaced_at DESC, account_id LIMIT 1)
           ),$10,$11,$12,$13,$13)
         ON CONFLICT (account_id, wallet_pubkey, transfer_id) DO UPDATE SET
           direction = EXCLUDED.direction,
           type = EXCLUDED.type,
           amount_sats = EXCLUDED.amount_sats,
           counterparty_pubkey = EXCLUDED.counterparty_pubkey,
           counterparty_pubkeys = EXCLUDED.counterparty_pubkeys,
           counterparty_account_id = EXCLUDED.counterparty_account_id,
           spark_invoice = EXCLUDED.spark_invoice,
           transfer_created_at = EXCLUDED.transfer_created_at,
           transfer_updated_at = ${TRANSFER_UPDATED_AT_NEXT},
           status = ${TRANSFER_STATUS_NEXT},
           last_seen_at = GREATEST(EXCLUDED.last_seen_at, wallet_transfer.last_seen_at)
         WHERE (EXCLUDED.transfer_updated_at IS NULL
            OR wallet_transfer.transfer_updated_at IS NULL
            OR EXCLUDED.transfer_updated_at >= wallet_transfer.transfer_updated_at)
           AND ${TRANSFER_VALUES_CHANGE}`,
        [
          row.accountId,
          row.walletPubkey,
          row.transferId,
          row.direction,
          row.type,
          row.status,
          row.amountSats,
          row.counterpartyPubkey,
          postgresTextArrayLiteral(row.counterpartyPubkeys),
          row.sparkInvoice,
          row.transferCreatedAt,
          row.transferUpdatedAt,
          row.seenAt,
        ],
      );
      const after = (
        await tx.query<TransferSqlRow>(
          `SELECT wallet_pubkey, direction, type, status, amount_sats, counterparty_pubkey,
                  counterparty_pubkeys, counterparty_account_id, spark_invoice,
                  transfer_created_at, transfer_updated_at,
                  (direction = 'out' AND status = 'completed' AND type = 'transfer'
                   AND ${SHOP_EXISTS_SQL}) AS is_shop_payment
           FROM wallet_transfer WHERE account_id = $1 AND wallet_pubkey = $2 AND transfer_id = $3`,
          [row.accountId, row.walletPubkey, row.transferId],
        )
      )[0];
      // Prefer the exact composite-key row; otherwise compare the same observed
      // transfer from another wallet while still reporting this row as inserted.
      const before = beforeRows.find((candidate) => candidate.wallet_pubkey === row.walletPubkey);
      const comparable = before ?? beforeRows[0];
      const stored =
        after === undefined ? undefined : recordFromSql(row.accountId, row.transferId, after);
      return {
        inserted: before === undefined,
        updated:
          comparable !== undefined &&
          after !== undefined &&
          stored !== undefined &&
          (!substantiveEqual(recordFromSql(row.accountId, row.transferId, comparable), stored) ||
            comparable.counterparty_account_id !== after.counterparty_account_id),
        shopPaymentBecameCompleted:
          after?.is_shop_payment === true && before?.is_shop_payment !== true,
      };
    });
  }

  async upsertTokenTransaction(row: WalletTokenTransactionRecord): Promise<void> {
    await this.sql.execute(
      `INSERT INTO wallet_token_transaction
         (account_id, wallet_pubkey, transaction_hash, token_identifier, direction, amount,
          counterparty_pubkeys, input_count, resolved_input_count, spark_invoices, type, status,
          transaction_created_at, transaction_expiry_at, first_seen_at, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6::numeric,$7::text[],$8,$9,$10::text[],$11,$12,$13,$14,$15,$15)
       ON CONFLICT (account_id, wallet_pubkey, transaction_hash) DO UPDATE SET
         token_identifier = EXCLUDED.token_identifier,
         direction = ${tokenProjectionNext('direction')},
         amount = ${tokenProjectionNext('amount')},
         counterparty_pubkeys = ${tokenProjectionNext('counterparty_pubkeys')},
         input_count = ${TOKEN_INPUT_COUNT_NEXT},
         resolved_input_count = ${TOKEN_RESOLVED_INPUT_COUNT_NEXT},
         spark_invoices = EXCLUDED.spark_invoices,
         type = EXCLUDED.type,
         status = EXCLUDED.status,
         transaction_created_at = EXCLUDED.transaction_created_at,
         transaction_expiry_at = EXCLUDED.transaction_expiry_at,
         last_seen_at = EXCLUDED.last_seen_at
       WHERE EXCLUDED.last_seen_at >= wallet_token_transaction.last_seen_at
         AND ${TOKEN_VALUES_CHANGE}`,
      [
        row.accountId,
        row.walletPubkey,
        row.transactionHash,
        row.tokenIdentifier,
        row.direction,
        row.amount,
        postgresTextArrayLiteral(row.counterpartyPubkeys),
        row.inputCount,
        row.resolvedInputCount,
        postgresTextArrayLiteral(row.sparkInvoices),
        row.type,
        row.status,
        row.transactionCreatedAt,
        row.transactionExpiryAt,
        row.seenAt,
      ],
    );
  }

  async markFullSync(accountId: string, walletPubkey: string, syncedAt: Date): Promise<void> {
    await this.sql.execute(
      `INSERT INTO wallet_transfer_sync (account_id, wallet_pubkey, last_full_sync_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (account_id, wallet_pubkey) DO UPDATE SET
         last_full_sync_at = EXCLUDED.last_full_sync_at`,
      [accountId, walletPubkey, syncedAt],
    );
  }

  async shopPaymentSats(accountId: string, fromUtcDay: string, toUtcDay: string): Promise<number> {
    const rows = await this.sql.query<{ sats: number | string | bigint | null }>(
      `SELECT COALESCE(SUM(wallet_transfer.amount_sats), 0) AS sats
       FROM wallet_transfer
       WHERE wallet_transfer.account_id = $1
         AND wallet_transfer.direction = 'out'
         AND wallet_transfer.status = 'completed'
         AND wallet_transfer.type = 'transfer'
         AND ${SHOP_EXISTS_SQL}
         AND (COALESCE(wallet_transfer.transfer_updated_at, wallet_transfer.transfer_created_at)
              AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date`,
      [accountId, fromUtcDay, toUtcDay],
    );
    return Number(rows[0]?.sats ?? 0);
  }

  // The status is a literal so `wallet_transfer_pending_idx` (partial on
  // `status = 'pending'`, prefix `account_id`) serves the statement.
  async shopPaymentPendingSats(
    accountId: string,
    fromUtcDay: string,
    toUtcDay: string,
  ): Promise<number> {
    const rows = await this.sql.query<{ sats: number | string | bigint }>(
      `SELECT COALESCE(SUM(wallet_transfer.amount_sats), 0) AS sats
       FROM wallet_transfer
       WHERE wallet_transfer.account_id = $1
         AND wallet_transfer.direction = 'out'
         AND wallet_transfer.status = 'pending'
         AND wallet_transfer.type = 'transfer'
         AND ${SHOP_EXISTS_SQL}
         AND (COALESCE(wallet_transfer.transfer_updated_at, wallet_transfer.transfer_created_at)
              AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date`,
      [accountId, fromUtcDay, toUtcDay],
    );
    return Number(rows[0]?.sats ?? 0);
  }

  async hasShopPayment(
    accountId: string,
    fromUtcDay: string,
    toUtcDay: string,
    minSats = 1,
  ): Promise<boolean> {
    return (await this.shopPaymentSats(accountId, fromUtcDay, toUtcDay)) >= minSats;
  }
  async findObservedCounterparties(
    accountId: string,
    keys: readonly { id: string; direction: WalletTransferDirection }[],
  ): Promise<Map<string, string[]>> {
    // PostgreSQL text cannot contain NUL, so such ids cannot have stored rows.
    const searchableKeys = keys.filter((key) => !key.id.includes('\u0000'));
    const rows = await this.sql.query<{ id: string; account_id: string }>(
      `SELECT DISTINCT transfer.transfer_id AS id, resolved.account_id::text AS account_id
       FROM unnest($2::text[], $3::text[]) AS k(id, direction)
       JOIN wallet_transfer AS transfer
         ON transfer.account_id = $1 AND transfer.transfer_id = k.id
        AND transfer.direction = k.direction
       CROSS JOIN LATERAL (
         SELECT COALESCE(
           (SELECT id FROM account
            WHERE spark_pubkey = transfer.counterparty_pubkey
              AND spark_pubkey_verified_at IS NOT NULL
            ORDER BY id LIMIT 1),
           (SELECT account_id FROM previous_wallet
            WHERE spark_pubkey = transfer.counterparty_pubkey
            ORDER BY replaced_at DESC, account_id LIMIT 1)
         ) AS account_id
       ) AS resolved
       WHERE transfer.type = 'transfer'
         AND transfer.status = 'completed'
         AND transfer.counterparty_pubkeys <@ ARRAY[transfer.counterparty_pubkey]
         AND resolved.account_id IS NOT NULL
         AND resolved.account_id <> transfer.account_id
       ORDER BY id, account_id`,
      [
        accountId,
        postgresTextArrayLiteral(searchableKeys.map((key) => key.id)),
        postgresTextArrayLiteral(searchableKeys.map((key) => key.direction)),
      ],
    );
    const result = new Map<string, string[]>();
    for (const row of rows) {
      result.set(row.id, [...(result.get(row.id) ?? []), row.account_id]);
    }
    return result;
  }

  async listObservedPayments(
    accountId: string,
    walletPubkey: string,
    limit: number,
    window: ObservedPaymentWindow = {},
  ): Promise<ObservedPayment[]> {
    const params: unknown[] = [accountId, walletPubkey, limit];
    const rows = await this.sql.query<{
      transfer_id: string;
      direction: WalletTransferDirection;
      amount_sats: number | string | bigint;
      paid_at: Date | string;
      spark_invoice: string | null;
    }>(
      `${observedPaymentsSql(window, params)}
       ORDER BY paid_at DESC, t.transfer_id COLLATE "C" DESC
       LIMIT $3`,
      params,
    );
    return rows.map((row) => ({
      id: row.transfer_id,
      direction: row.direction,
      amountSats: Number(row.amount_sats),
      paidAt: new Date(row.paid_at),
      sparkInvoice: row.spark_invoice,
    }));
  }

  async listCompletedPayments(
    accountId: string,
    walletPubkey: string,
    limit: number,
    window: Omit<ObservedPaymentWindow, 'paymentId'> = {},
  ): Promise<CompletedPayment[]> {
    const params: unknown[] = [accountId, walletPubkey, limit];
    const reportedWindow = windowSql(window, params, 'p.paid_at', 'p.payment_id');
    // One statement reads one snapshot. A full page of reports needs no older observed row.
    const rows = await this.sql.query<{
      payment_id: string;
      direction: WalletTransferDirection;
      amount_sats: number | string | bigint;
      paid_at: Date | string;
      category: CompletedPayment['category'];
      counterparty_account_id: string | null;
      payment_hash: string | null;
      invoice: string | null;
    }>(
      `WITH reported AS (
         SELECT p.payment_id, p.direction, p.amount_sats, p.paid_at, p.category,
                p.counterparty_account_id, p.payment_hash, p.invoice
         FROM wallet_payment AS p
         WHERE p.account_id = $1 AND p.status = 'completed'${reportedWindow}
         ORDER BY p.paid_at DESC, p.payment_id COLLATE "C" DESC
         LIMIT $3
       ), observed AS (
         ${observedPaymentsSql(window, params)}
         AND ((SELECT count(*) FROM reported) < $3
              OR ${OBSERVED_PAID_AT} >= (SELECT min(paid_at) FROM reported))
         ORDER BY paid_at DESC, t.transfer_id COLLATE "C" DESC
         LIMIT $3
       )
       SELECT * FROM (
         SELECT * FROM reported
         UNION ALL
         SELECT transfer_id, direction, amount_sats, paid_at, 'unknown', NULL::uuid, NULL::text,
                spark_invoice
         FROM observed
       ) AS payment
       ORDER BY paid_at DESC, payment_id COLLATE "C" DESC
       LIMIT $3`,
      params,
    );
    return rows.map((row) => ({
      paymentId: row.payment_id,
      direction: row.direction,
      amountSats: Number(row.amount_sats),
      paidAt: new Date(row.paid_at),
      category: row.category,
      counterpartyAccountId: row.counterparty_account_id,
      paymentHash: row.payment_hash,
      invoice: row.invoice,
    }));
  }

  async listTillReceipts(query: TillReceiptQuery): Promise<TillReceipt[]> {
    const rows = await this.sql.query<{
      id: string;
      amount_sats: number | string | bigint;
      received_at: Date | string;
      lightning: boolean;
    }>(
      `WITH own_key AS (
         SELECT spark_pubkey AS pubkey FROM account WHERE id = $1 AND spark_pubkey IS NOT NULL
         UNION
         SELECT spark_pubkey FROM previous_wallet WHERE account_id = $1
         UNION
         -- Every wallet whose transfers the account holds, also one an account merge moved in.
         SELECT DISTINCT wallet_pubkey FROM wallet_transfer WHERE account_id = $1
       ),
       till_charge AS (
         SELECT id, lower(btrim(spark_invoice)) AS spark_invoice, paid_at
         FROM pos_charge
         WHERE account_id = $1
           AND (status = 'pending'
                OR (status = 'paid' AND paid_at >= $2::timestamptz - $4 * interval '1 millisecond'))
       ),
       received AS (
         -- A row that is not a payment from someone else, settled a charge, or is withheld
         -- marks its whole transfer id; only transfer ids without such a row are listed.
         SELECT t.transfer_id, t.type, t.amount_sats, t.transfer_created_at,
                (NOT (t.counterparty_pubkeys && ARRAY(SELECT pubkey FROM own_key))
                  AND NOT EXISTS (
                    SELECT 1 FROM till_charge AS c
                    WHERE t.spark_invoice IS NOT NULL AND c.spark_invoice = lower(btrim(t.spark_invoice))
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM wallet_payment AS p
                    JOIN pos_charge_invoice AS i ON i.payment_hash = lower(btrim(p.payment_hash))
                    JOIN till_charge AS c ON c.id = i.charge_id
                    WHERE p.account_id = $1 AND p.payment_id = t.transfer_id AND p.direction = 'in'
                  )
                  AND NOT (
                    t.type = 'preimage_swap'
                    AND NOT EXISTS (
                      SELECT 1 FROM wallet_payment AS p
                      WHERE p.account_id = $1 AND p.payment_id = t.transfer_id AND p.direction = 'in'
                        AND p.payment_hash IS NOT NULL
                    )
                    AND EXISTS (
                      SELECT 1
                      FROM till_charge AS c
                      CROSS JOIN LATERAL (
                        SELECT min(created_at) AS first_at FROM pos_charge_invoice WHERE charge_id = c.id
                      ) AS issued
                      WHERE issued.first_at IS NOT NULL
                        AND t.transfer_created_at >= issued.first_at - $4 * interval '1 millisecond'
                        AND t.transfer_created_at
                            <= COALESCE(c.paid_at, $3::timestamptz) + $4 * interval '1 millisecond'
                        AND NOT EXISTS (
                          SELECT 1 FROM wallet_transfer AS s
                          WHERE s.account_id = $1 AND s.direction = 'in' AND s.status = 'completed'
                            AND c.spark_invoice IS NOT NULL
                            AND lower(btrim(s.spark_invoice)) = c.spark_invoice
                        )
                        AND NOT EXISTS (
                          SELECT 1
                          FROM wallet_payment AS p
                          JOIN pos_charge_invoice AS i ON i.payment_hash = lower(btrim(p.payment_hash))
                          WHERE p.account_id = $1 AND p.direction = 'in' AND i.charge_id = c.id
                        )
                    )
                  )) AS listed
         FROM wallet_transfer AS t
         WHERE t.account_id = $1
           AND t.direction = 'in'
           AND t.status = 'completed'
           AND t.type IN ('preimage_swap', 'transfer')
           AND t.transfer_created_at >= $2
           AND t.transfer_created_at <= $3::timestamptz + $4 * interval '1 millisecond'
       )
       SELECT transfer_id AS id, bool_or(type = 'preimage_swap') AS lightning,
              sum(amount_sats) AS amount_sats, min(transfer_created_at) AS received_at
       FROM received
       GROUP BY transfer_id
       HAVING bool_and(listed)
       ORDER BY received_at DESC, id DESC
       LIMIT $5`,
      [
        query.accountId,
        new Date(query.sinceMs),
        new Date(query.nowMs),
        query.clockAllowanceMs,
        query.limit,
      ],
    );
    return rows.map((row) => ({
      id: row.id,
      amountSats: Number(row.amount_sats),
      receivedAt: row.received_at instanceof Date ? row.received_at : new Date(row.received_at),
      kind: row.lightning ? 'lightning' : 'spark',
    }));
  }
}
