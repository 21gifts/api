/**
 * Proof of an OpenCryptoPay v2 payment (`docs/shop-stablecoin-payment.md`,
 * OpenCryptoPay v2, Proof): the v2 answers of `GET /lnurlp/tx/:username`, the
 * Spark acceptance rules, and the safety net that reads an undecided Spark
 * transfer again.
 *
 * An EVM proof goes through the verification, storing, and submitting of
 * `shop-proof.ts`; only the proof window, the codes, and the recorded
 * rejections are v2's own. A Spark proof is decided under the locks of a
 * settled BOLT11 (account, charge, payment).
 */

import type { Account } from '@/lib/auth/store';
import { errorLogFields, logEvent } from '@/lib/log';
import {
  lockPaymentAndCharge,
  markPaymentPaid,
  recordSecondReceipt,
  shopMethodByName,
  shopResponse,
} from '@/lib/shop-payment';
import type {
  ShopDetails,
  ShopPayment,
  ShopProof,
  ShopSparkProof,
  ShopSparkRejection,
  ShopTx,
} from '@/lib/shop-payment-store';
import {
  SHOP_V2_RETRY_SECONDS,
  paymentSeen,
  shopV2Error,
  type ShopPaymentsV2,
  type ShopV2Query,
} from '@/lib/shop-payment-v2';
import {
  SHOP_MAX_LOOKUPS_PER_QUOTE,
  bringForward,
  findRepeat,
  newEvmProof,
  parseProofForm,
  shopProofContext,
  type ShopProofContext,
} from '@/lib/shop-proof';
import type { ShopSparkLookup, ShopSparkTransfer } from '@/lib/shop-spark';
import { normalizeUuid } from '@/lib/uuid';

/** Budget of the outside calls of one v2 proof request (it answers within 15 s). */
export const SHOP_V2_PROOF_BUDGET_MS = 13_000;
/** The quote of issued details stays valid at the proof URL this long after `expiryDate`. */
export const SHOP_V2_PROOF_WINDOW_MS = 15 * 60_000;
/** Transfer IDs nobody has seen that one client may leave on one payment. */
export const SHOP_V2_MAX_SPARK_REPORTS = 20;
/** Time between two safety-net reads of an undecided Spark transfer. */
export const SHOP_V2_SPARK_REREAD_MS = 60_000;
/** Payments one safety-net run reads; one read of the wallet serves all reports of a payment. */
const SPARK_READS_PER_RUN = 4;
/** Reports one safety-net run takes. */
const SPARK_ROWS_PER_RUN = 100;
/** Deadline of one safety-net read. */
const SPARK_READ_TIMEOUT_MS = 5_000;
/** A transfer that was seen and still settles is read for this long after the proof window. */
const SPARK_SETTLING_LIMIT_MS = 24 * 60 * 60_000;
/** A lookup row the watcher closed after this age expired; it decided nothing. */
const LOOKUP_LIFETIME_MS = 60 * 60_000;
/** The transfer list is read from this long before the first Spark details. */
const SPARK_LOOKBACK_MS = 60 * 60_000;
/** `retryAfter` of an undecided proof, in seconds. */
export const SHOP_V2_PROOF_RETRY_SECONDS = 5;

/** The proof kinds of the v2 text. */
const PROOF_KINDS = ['tx', 'hex', 'userOp', 'sender'] as const;

/** The decision about a proof. */
type Verdict = { kind: 'accepted'; txId: string } | { kind: 'pending' } | { kind: 'rejected' };

/**
 * The verdict of a stored EVM proof. A proof that was not accepted before a
 * Spark transfer paid the payment is a double payment: rejected once its
 * transfer was seen, whatever Orchestra makes of it. A payment paid over
 * Lightning is left to the proof's own order, because Orchestra pays the
 * shop that way.
 *
 * @param proof - Stored proof.
 * @param payment - Its payment, or `null` when it is gone.
 * @returns Accepted, still undecided, or rejected.
 */
function evmVerdict(proof: ShopProof, payment: ShopPayment | null): Verdict {
  if (
    payment !== null &&
    payment.paidBy === 'spark' &&
    proof.logIndex !== null &&
    !(proof.result === 'accepted' && proof.resolvedAt! < payment.paidAt!)
  ) {
    return { kind: 'rejected' };
  }
  if (proof.result === 'accepted') {
    return { kind: 'accepted', txId: proof.txHash };
  }
  return { kind: proof.result === null || proof.result === 'stuck' ? 'pending' : 'rejected' };
}

/**
 * Write a verdict; a rejection uses the details up, so the next callback
 * issues new ones at once.
 *
 * @param v2 - Service.
 * @param quoteId - The details.
 * @param verdict - The decision.
 * @returns The response.
 */
async function answer(v2: ShopPaymentsV2, quoteId: string, verdict: Verdict): Promise<Response> {
  switch (verdict.kind) {
    case 'accepted':
      return shopResponse({ version: 2, txId: verdict.txId }, 200);
    case 'pending':
      return shopV2Error('PROOF_PENDING', { retryAfter: SHOP_V2_PROOF_RETRY_SECONDS });
    case 'rejected':
      await v2.shop.store.transaction((tx) => tx.closeDetails(quoteId, v2.shop.deps.now()));
      return shopV2Error('PROOF_REJECTED');
  }
}

/**
 * `GET /lnurlp/tx/:username`, checked in the order of section 11.3. The
 * version is taken from the quote: a v1 quote is left to v1.
 *
 * @param v2 - Service.
 * @param account - The username's account.
 * @param query - All query values.
 * @param overLimit - `true` when the rate limiter refused the request; only a
 *   recorded result answers then.
 * @param clientKey - `clientRateLimitKey` of the request.
 * @returns The v2 response, or `null` when v1 answers the request.
 */
export async function handleShopProofV2(
  v2: ShopPaymentsV2,
  account: Account,
  query: ShopV2Query,
  overLimit: boolean,
  clientKey: string | null,
): Promise<Response | null> {
  const startMs = v2.shop.deps.now();
  const deadlineMs = startMs + SHOP_V2_PROOF_BUDGET_MS;
  const refuse = (code: 'INVALID_REQUEST' | 'QUOTE_EXPIRED', field?: string): Response =>
    overLimit
      ? shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS })
      : shopV2Error(code, field === undefined ? {} : { field });
  const quotes = query['quote'] ?? [];
  if (quotes.length !== 1 || quotes[0] === '') {
    return refuse('INVALID_REQUEST', 'quote');
  }
  const quoteId = normalizeUuid(quotes[0]!);
  const context = quoteId === null ? null : await shopProofContext(v2.shop, quoteId);
  if (context === null) {
    return refuse('QUOTE_EXPIRED');
  }
  const details = await v2.shop.store.transaction((tx) => tx.getDetails(context.quote.id));
  if (details === null) {
    return null;
  }
  // After the proof window no recorded result answers either; the watcher and
  // the safety net still finish an undecided payment.
  if (
    context.payment.accountId !== account.id ||
    startMs >= details.expiresAt.getTime() + SHOP_V2_PROOF_WINDOW_MS
  ) {
    return refuse('QUOTE_EXPIRED');
  }
  const invalid = invalidProofField(query, details);
  if (invalid !== null) {
    return refuse('INVALID_REQUEST', invalid);
  }
  return details.method === 'Spark'
    ? sparkProof(v2, context, details, query['tx']![0]!, overLimit ? null : deadlineMs, clientKey)
    : evmProof(v2, context, details, query, overLimit ? null : deadlineMs);
}

/**
 * The parameter at fault of a proof request: a method or asset that is
 * missing, repeated, or not the details'; `proof` for none or more than one
 * proof kind; else a kind that is repeated, that the details do not accept,
 * or whose value is malformed.
 *
 * @param query - All query values.
 * @param details - The details the quote names.
 * @returns The parameter, or `null` when the request is well formed.
 */
function invalidProofField(query: ShopV2Query, details: ShopDetails): string | null {
  for (const key of ['method', 'asset'] as const) {
    const values = query[key] ?? [];
    if (values.length !== 1 || values[0]!.toLowerCase() !== details[key].toLowerCase()) {
      return key;
    }
  }
  const [kind, ...others] = PROOF_KINDS.filter((name) => query[name] !== undefined);
  if (kind === undefined || others.length > 0) {
    return 'proof';
  }
  const [value, ...repeats] = query[kind]!;
  if (value === undefined || repeats.length > 0) {
    return kind;
  }
  if (details.method === 'Spark') {
    return kind === 'tx' && normalizeUuid(value) !== null ? null : kind;
  }
  if (kind === 'sender' || details.method === 'Lightning') {
    return kind;
  }
  return parseProofForm(kind === 'hex' ? { tx: null, hex: value } : { tx: value, hex: null }) ===
    null
    ? kind
    : null;
}

// ─── EVM ──────────────────────────────────────────────────────────────────

/**
 * Record on the hash's lookup row that a proof was received, or rejected
 * without a stored proof, so that its repeats get the same answer. At most
 * {@link SHOP_MAX_LOOKUPS_PER_QUOTE} rows per quote.
 *
 * @param v2 - Service.
 * @param context - Quote context.
 * @param details - The details.
 * @param chainId - Chain id.
 * @param hash - Normalised hash.
 * @param rejected - `true` closes the row as rejected.
 */
async function recordHash(
  v2: ShopPaymentsV2,
  context: ShopProofContext,
  details: ShopDetails,
  chainId: number,
  hash: string,
  rejected: boolean,
): Promise<void> {
  await v2.shop.store.transaction(async (tx) => {
    const now = new Date(v2.shop.deps.now());
    await tx.lockQuote(context.quote.id);
    const row = await tx.findLookup(chainId, hash, context.quote.id);
    if (row !== null) {
      if (rejected && row.doneAt === null) {
        await tx.updateLookup(row.id, { doneAt: now });
      }
      return;
    }
    if ((await tx.countLookups(context.quote.id)) >= SHOP_MAX_LOOKUPS_PER_QUOTE) {
      return;
    }
    await tx.insertLookup({
      id: v2.shop.newId(),
      quoteId: context.quote.id,
      method: details.method,
      asset: details.asset,
      chainId,
      hash,
      nextTryAt: new Date(now.getTime() + SHOP_V2_SPARK_REREAD_MS),
      tries: 0,
      doneAt: rejected ? now : null,
      createdAt: now,
    });
  });
}

/**
 * A proof of an EVM method inside its proof window. A recorded result wins
 * over every other rule; a hash is accepted until the window ends, a `hex`
 * transaction only when the api received it before `expiryDate`. A signed
 * transaction is not broadcast once the payment is paid, ended, or being paid
 * another way; when another payment completed it or is being confirmed, the
 * transaction is rejected, also after `expiryDate`.
 *
 * @param v2 - Service.
 * @param context - Quote context.
 * @param details - The details.
 * @param query - A well-formed query.
 * @param deadlineMs - Request deadline, or `null` over the rate limit.
 * @returns The response.
 */
async function evmProof(
  v2: ShopPaymentsV2,
  context: ShopProofContext,
  details: ShopDetails,
  query: ShopV2Query,
  deadlineMs: number | null,
): Promise<Response> {
  const { shop } = v2;
  const method = shopMethodByName(details.method)!;
  const form = parseProofForm({
    tx: (query['tx'] ?? query['userOp'])?.[0] ?? null,
    hex: query['hex']?.[0] ?? null,
  })!;
  const url = shop.deps.config?.evmRpc.get(method.chainId);
  const verdictOf = async (proof: ShopProof): Promise<Verdict> =>
    evmVerdict(proof, await shop.store.transaction((tx) => tx.getPayment(context.payment.id)));
  const stored = await findRepeat(shop, context, method.chainId, form, details.asset);
  if (stored !== null) {
    const row =
      url === undefined || deadlineMs === null
        ? stored
        : await bringForward(shop, stored, url, deadlineMs);
    return answer(v2, details.id, await verdictOf(row));
  }
  const lookup = await shop.store.transaction((tx) =>
    tx.findLookup(method.chainId, form.hash, details.id),
  );
  if (
    lookup !== null &&
    lookup.doneAt !== null &&
    lookup.doneAt.getTime() - lookup.createdAt.getTime() < LOOKUP_LIFETIME_MS
  ) {
    return answer(v2, details.id, { kind: 'rejected' });
  }
  if (deadlineMs === null) {
    return shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS });
  }
  if (form.kind === 'hex') {
    const other = await shop.store.transaction(async (tx) => {
      const status = (await tx.getPayment(context.payment.id))?.status;
      return {
        ended: status !== 'open',
        paid:
          status === 'accepted' || status === 'paid' || (await paymentSeen(tx, context.payment.id)),
      };
    });
    if (!other.paid && lookup === null && shop.deps.now() >= details.expiresAt.getTime()) {
      return shopV2Error('QUOTE_EXPIRED');
    }
    if (other.paid || other.ended) {
      await recordHash(v2, context, details, method.chainId, form.hash, true);
      return answer(v2, details.id, { kind: 'rejected' });
    }
  }
  if (url === undefined) {
    await recordHash(v2, context, details, method.chainId, form.hash, false);
    return answer(v2, details.id, { kind: 'pending' });
  }
  // Again under the payment's lock: the verification above took RPC time.
  const mayStore = async (tx: ShopTx): Promise<boolean> =>
    (await tx.getPayment(context.payment.id))?.status === 'open' &&
    !(await paymentSeen(tx, context.payment.id));
  const outcome = await newEvmProof(
    shop,
    context,
    method,
    details.asset,
    form,
    url,
    deadlineMs,
    mayStore,
  );
  switch (outcome.kind) {
    case 'proof': {
      const verdict = await verdictOf(outcome.proof);
      // The first answer to a transaction this request may have broadcast is
      // never a refusal; a repeat gets the recorded result.
      return answer(
        v2,
        details.id,
        outcome.broadcast && verdict.kind === 'rejected' ? { kind: 'pending' } : verdict,
      );
    }
    case 'not_found':
      return answer(v2, details.id, { kind: 'pending' });
    case 'unavailable':
      await recordHash(v2, context, details, method.chainId, form.hash, false);
      return answer(v2, details.id, { kind: 'pending' });
    case 'used':
    case 'rejected':
      await recordHash(v2, context, details, method.chainId, form.hash, true);
      return answer(v2, details.id, { kind: 'rejected' });
  }
}

// ─── Spark ────────────────────────────────────────────────────────────────

/**
 * What the acceptance rules say about a transfer the api has seen.
 *
 * @param payment - The payment.
 * @param details - Every Spark details row issued for it.
 * @param transfer - The transfer.
 * @returns The broken rule, or `null` when it pays the payment.
 */
function sparkRejection(
  payment: ShopPayment,
  details: readonly ShopDetails[],
  transfer: ShopSparkTransfer & { createdAt: Date },
): ShopSparkRejection | null {
  if (transfer.state === 'returned') {
    return 'returned';
  }
  if (!transfer.incoming) {
    return 'mismatch';
  }
  if (transfer.amountSats !== payment.amountSats) {
    return 'amount';
  }
  const createdMs = transfer.createdAt.getTime();
  return details.some(
    (row) => createdMs >= row.createdAt.getTime() && createdMs < row.expiresAt.getTime(),
  )
    ? null
    : 'time';
}

/**
 * The verdict of a stored Spark proof.
 *
 * @param proof - Stored proof, or `null` when none is stored.
 * @returns Accepted, still undecided, or rejected.
 */
function sparkVerdict(proof: ShopSparkProof | null): Verdict {
  if (proof?.status === 'accepted') {
    return { kind: 'accepted', txId: proof.transferId };
  }
  return { kind: proof?.status === 'rejected' ? 'rejected' : 'pending' };
}

/**
 * Until when an undecided transfer is followed.
 *
 * @param giveUpAt - End of the proof window.
 * @param settling - Whether the transfer was seen.
 * @returns The instant in epoch milliseconds.
 */
function sparkReadEndMs(giveUpAt: Date, settling: boolean): number {
  return giveUpAt.getTime() + (settling ? SPARK_SETTLING_LIMIT_MS : 0);
}

/**
 * When the safety net reads an undecided transfer next.
 *
 * @param giveUpAt - End of the proof window.
 * @param settling - Whether the transfer was seen.
 * @param nowMs - Clock.
 * @returns The instant, or `null` when it is no longer read.
 */
function nextSparkRead(giveUpAt: Date, settling: boolean, nowMs: number): Date | null {
  const endMs = sparkReadEndMs(giveUpAt, settling);
  return nowMs >= endMs ? null : new Date(Math.min(nowMs + SHOP_V2_SPARK_REREAD_MS, endMs));
}

/**
 * Apply one read of a Spark transfer to the proof of a details quote, under
 * the account, charge, and payment locks, once: an accepted transfer pays the
 * payment and its till charge. When another payment already paid it, the
 * transfer is a double payment: rejected, and its sats are recorded as a
 * second receipt. Two payers can hold the same details, so what one transfer
 * did says nothing about another one of the same details.
 *
 * @param v2 - Service.
 * @param details - The details the wallet named.
 * @param transferId - Transfer ID, lowercase.
 * @param lookup - What the read found.
 * @param clientRef - The client that reports it, or `null` for a row that is
 *   stored already.
 * @returns The stored proof, or `null` when nothing was stored.
 * @throws When the payment kept moving between accounts; the wallet repeats.
 */
function applySparkLookup(
  v2: ShopPaymentsV2,
  details: ShopDetails,
  transferId: string,
  lookup: ShopSparkLookup,
  clientRef: string | null,
): Promise<ShopSparkProof | null> {
  return v2.shop.store.transaction(async (tx) => {
    const locked = await lockPaymentAndCharge(tx, await tx.getPayment(details.paymentId));
    if (locked === null) {
      throw new Error('Shop payment moved during its Spark proof');
    }
    const { payment, charge } = locked;
    const nowMs = v2.shop.deps.now();
    const reports = await tx.sparkProofsOf(payment.id);
    const known = reports.find(
      (row) => row.quoteId === details.id && row.transferId === transferId,
    );
    if (known !== undefined && known.resolvedAt !== null) {
      return known;
    }
    const transfer =
      lookup.kind === 'found' && lookup.transfer.createdAt !== null
        ? { ...lookup.transfer, createdAt: lookup.transfer.createdAt }
        : null;
    // The limit counts one client's own reports, so nobody takes another one's place.
    if (
      known === undefined &&
      transfer === null &&
      reports.filter((row) => row.status === 'reported' && row.clientRef === clientRef).length >=
        SHOP_V2_MAX_SPARK_REPORTS
    ) {
      return null;
    }
    const giveUpAt = new Date(details.expiresAt.getTime() + SHOP_V2_PROOF_WINDOW_MS);
    const row: ShopSparkProof = known ?? {
      id: v2.shop.newId(),
      paymentId: payment.id,
      quoteId: details.id,
      transferId,
      status: 'reported',
      reason: null,
      nextTryAt: nextSparkRead(giveUpAt, false, nowMs),
      giveUpAt,
      resolvedAt: null,
      createdAt: new Date(nowMs),
      clientRef,
    };
    if (known === undefined) {
      await tx.insertSparkProof(row);
    }
    const others = (await tx.sparkProofsFor(transferId)).filter((other) => other.id !== row.id);
    const used = others.some((other) => other.status === 'accepted' || other.reason === 'double');
    const sparkDetails = (await tx.detailsOf(payment.id)).filter(
      (other) => other.method === 'Spark',
    );
    const rejection =
      transfer === null ? null : used ? 'used' : sparkRejection(payment, sparkDetails, transfer);
    if (transfer === null || transfer.state === 'settling') {
      // Seen, not final: only a transfer that would be accepted holds back other
      // details, and one row holds it when it was reported under several details.
      const held = others.some((other) => other.status === 'settling');
      const settling =
        row.status === 'settling' || (transfer !== null && rejection === null && !held);
      const nextTryAt = nextSparkRead(row.giveUpAt, settling, nowMs);
      if (nextTryAt === null) {
        logEvent(settling ? 'shop.alert.spark_unresolved' : 'shop.spark.unseen', {
          paymentId: payment.id,
          sparkProofId: row.id,
        });
      }
      return updated(
        await tx.updateSparkProof(row.id, {
          status: settling ? 'settling' : 'reported',
          nextTryAt,
        }),
        { ...row, nextTryAt },
      );
    }
    const decided = { nextTryAt: null, resolvedAt: new Date(nowMs) };
    if (rejection === null) {
      const double = payment.status === 'paid';
      const taken = await tx.updateSparkProof(
        row.id,
        double
          ? { ...decided, status: 'rejected', reason: 'double' }
          : { ...decided, status: 'accepted' },
      );
      if (taken !== null && taken !== 'conflict') {
        if (double) {
          await tx.closeDetails(details.id, nowMs);
          await recordSecondReceipt(
            tx,
            payment,
            { id: v2.shop.newId(), kind: 'spark', ref: transferId },
            nowMs,
          );
        } else {
          await receiveSpark(tx, { payment, charge }, taken, nowMs);
        }
        return taken;
      }
    }
    const reason = rejection ?? 'used';
    await tx.closeDetails(details.id, nowMs);
    logEvent('shop.spark.rejected', { paymentId: payment.id, sparkProofId: row.id, reason });
    const patch = { ...decided, status: 'rejected', reason } as const;
    return updated(await tx.updateSparkProof(row.id, patch), { ...row, ...patch });
  });
}

/**
 * The row after an update that touches no unique value, or that lost it.
 *
 * @param result - Result of the update.
 * @param fallback - The row when the update changed nothing.
 * @returns The row.
 */
function updated(
  result: ShopSparkProof | null | 'conflict',
  fallback: ShopSparkProof,
): ShopSparkProof {
  return result === null || result === 'conflict' ? fallback : result;
}

/**
 * The shop holds the sats of an accepted transfer: pay the payment, or log
 * them when it was already closed.
 *
 * @param tx - Transaction with the locks of `markPaymentPaid`.
 * @param locked - The payment and its charge.
 * @param proof - The accepted proof.
 * @param nowMs - Clock.
 */
async function receiveSpark(
  tx: ShopTx,
  locked: NonNullable<Awaited<ReturnType<typeof lockPaymentAndCharge>>>,
  proof: ShopSparkProof,
  nowMs: number,
): Promise<void> {
  const { payment, charge } = locked;
  const ids = { paymentId: payment.id, sparkProofId: proof.id };
  logEvent('shop.spark.accepted', ids);
  if (
    (await markPaymentPaid(tx, payment, nowMs, { before: charge, marked: false }, 'spark')) === null
  ) {
    // The payment is closed: the accepted proof row is the record of the sats.
    logEvent('shop.alert.late_deposit', ids);
  }
}

/**
 * From when on the transfers of a payment's wallet are read.
 *
 * @param issued - Every details row of the payment, a Spark one among them.
 * @returns The instant, one hour before the first Spark details.
 */
function sparkReadStart(issued: readonly ShopDetails[]): Date {
  const spark = issued.filter((row) => row.method === 'Spark');
  return new Date(Math.min(...spark.map((row) => row.createdAt.getTime())) - SPARK_LOOKBACK_MS);
}

/**
 * A proof of the Spark method (section 11.4). The wallet's request is the
 * event: the transfer is read at once.
 *
 * @param v2 - Service.
 * @param context - Quote context.
 * @param details - The details.
 * @param rawTransferId - `tx`, a well-formed transfer ID.
 * @param deadlineMs - Request deadline, or `null` over the rate limit.
 * @param clientKey - `clientRateLimitKey` of the request.
 * @returns The response.
 */
async function sparkProof(
  v2: ShopPaymentsV2,
  context: ShopProofContext,
  details: ShopDetails,
  rawTransferId: string,
  deadlineMs: number | null,
  clientKey: string | null,
): Promise<Response> {
  const { payment } = context;
  const transferId = normalizeUuid(rawTransferId)!;
  const { known, issued } = await v2.shop.store.transaction(async (tx) => ({
    known: (await tx.sparkProofsOf(payment.id)).find(
      (row) => row.quoteId === details.id && row.transferId === transferId,
    ),
    issued: await tx.detailsOf(payment.id),
  }));
  if (known !== undefined && known.resolvedAt !== null) {
    return answer(v2, details.id, sparkVerdict(known));
  }
  if (deadlineMs === null) {
    return shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS });
  }
  const lookup = await v2.spark.find(
    payment.walletPubkey!,
    transferId,
    sparkReadStart(issued),
    deadlineMs,
  );
  const clientRef = v2.clientRef(payment, clientKey);
  const proof = await applySparkLookup(v2, details, transferId, lookup, clientRef);
  if (
    proof !== null &&
    proof.nextTryAt !== null &&
    watchSpark(v2, payment, [proof]) &&
    known === undefined
  ) {
    // The open stream may have told of it after the read and before the row was stored.
    inBackground(shopSparkTransferSeen(v2, transferId));
  }
  return answer(v2, details.id, sparkVerdict(proof));
}

/**
 * Let work that an event started run on; a failure is logged, and the safety
 * net reads the transfer again.
 *
 * @param work - The work.
 */
function inBackground(work: Promise<void>): void {
  work.catch((error: unknown) => {
    logEvent('shop.spark.read_failed', errorLogFields(error));
  });
}

/**
 * The Spark proofs of a payment that are still read: undecided, and inside
 * their time.
 *
 * @param v2 - Service.
 * @param paymentId - The payment.
 * @returns The proofs.
 */
async function openSparkProofs(v2: ShopPaymentsV2, paymentId: string): Promise<ShopSparkProof[]> {
  const rows = await v2.shop.store.transaction((tx) => tx.sparkProofsOf(paymentId));
  return rows.filter((row) => row.nextTryAt !== null);
}

/**
 * Follow the transfers of a payment's wallet while proofs of it are
 * undecided. Each time the event stream opens, all of them are read once,
 * because it repeats no missed event.
 *
 * @param v2 - Service.
 * @param payment - The payment.
 * @param rows - Its undecided proofs, at least one.
 * @returns `true` when the stream is open already.
 */
function watchSpark(
  v2: ShopPaymentsV2,
  payment: ShopPayment,
  rows: readonly ShopSparkProof[],
): boolean {
  const walletPubkey = payment.walletPubkey!;
  const catchUp = async (): Promise<void> => {
    const open = await openSparkProofs(v2, payment.id);
    if (open.length === 0) {
      v2.spark.unwatch(walletPubkey, payment.id);
    }
    await rereadSpark(v2, open, 1);
  };
  const ends = rows.map((row) => sparkReadEndMs(row.giveUpAt, row.status === 'settling'));
  return v2.spark.watch({
    accountId: payment.accountId,
    walletPubkey,
    paymentId: payment.id,
    untilMs: Math.max(...ends),
    onConnected: () => inBackground(catchUp()),
    onTransfer: (transferId) => inBackground(shopSparkTransferSeen(v2, transferId)),
  });
}

/**
 * Read undecided Spark proofs again, all those of one payment with one read
 * of its wallet, and follow the wallet on while any stays undecided.
 *
 * @param v2 - Service.
 * @param rows - The proofs.
 * @param maxPayments - Payments read at most; the others stay due.
 * @returns The proofs that were decided.
 */
async function rereadSpark(
  v2: ShopPaymentsV2,
  rows: readonly ShopSparkProof[],
  maxPayments: number,
): Promise<ShopSparkProof[]> {
  const decided: ShopSparkProof[] = [];
  for (const paymentId of [...new Set(rows.map((row) => row.paymentId))].slice(0, maxPayments)) {
    const ofPayment = rows.filter((row) => row.paymentId === paymentId);
    const { payment, issued } = await v2.shop.store.transaction(async (tx) => ({
      payment: await tx.getPayment(paymentId),
      issued: await tx.detailsOf(paymentId),
    }));
    const lookups = await v2.spark.findAll(
      payment!.walletPubkey!,
      [...new Set(ofPayment.map((row) => row.transferId))],
      sparkReadStart(issued),
      v2.shop.deps.now() + SPARK_READ_TIMEOUT_MS,
    );
    for (const row of ofPayment) {
      const details = issued.find((candidate) => candidate.id === row.quoteId)!;
      const lookup = lookups.get(row.transferId)!;
      const after = await applySparkLookup(v2, details, row.transferId, lookup, row.clientRef);
      if (after !== null && after.resolvedAt !== null) {
        decided.push(after);
      }
    }
    const open = await openSparkProofs(v2, paymentId);
    if (open.length === 0) {
      v2.spark.unwatch(payment!.walletPubkey!, paymentId);
    } else {
      watchSpark(v2, payment!, open);
    }
  }
  return decided;
}

/**
 * A transfer the events should have decided was decided by a periodic read.
 *
 * @param decided - The proofs that read decided.
 */
function logMissed(decided: readonly ShopSparkProof[]): void {
  for (const proof of decided) {
    logEvent('shop.defect.spark_proof_missed', {
      paymentId: proof.paymentId,
      sparkProofId: proof.id,
      status: proof.status,
    });
  }
}

/**
 * A transfer was seen, by the wallet's event stream or by the wallet transfer
 * worker: when it is one a wallet reported and that is still undecided,
 * decide it now.
 *
 * @param v2 - Service.
 * @param transferId - Transfer ID.
 * @param isPass - `true` when the periodic pass of the worker found it; a
 *   transfer decided then logs `shop.defect.spark_proof_missed`.
 * @returns Resolves when every undecided proof of it was read.
 */
export async function shopSparkTransferSeen(
  v2: ShopPaymentsV2,
  transferId: string,
  isPass = false,
): Promise<void> {
  const id = transferId.toLowerCase();
  const rows = await v2.shop.store.transaction((tx) => tx.sparkProofsFor(id));
  const undecided = rows.filter((proof) => proof.resolvedAt === null);
  const decided = await rereadSpark(v2, undecided, undecided.length);
  if (isPass) {
    logMissed(decided);
  }
}

/** Services whose undecided proofs of an earlier process are followed again. */
const resumed = new WeakSet<ShopPaymentsV2>();

/**
 * Safety net: read Spark transfers again that a wallet reported and that are
 * still undecided. The event stream of the wallet, or the payer's repeat,
 * should have brought the result; a transfer decided here logs
 * `shop.defect.spark_proof_missed`. The first run after a start follows the
 * wallets of all undecided proofs again, and what it decides itself is the
 * catch-up of the time the api was down, not a defect.
 *
 * @param v2 - Service.
 * @returns Resolves when the due proofs were read.
 * @throws Propagates store failures.
 */
export async function rereadShopSparkProofs(v2: ShopPaymentsV2): Promise<void> {
  const nowMs = v2.shop.deps.now();
  const isFirst = !resumed.has(v2);
  const rows = await v2.shop.store.transaction((tx) =>
    tx.dueSparkProofs(isFirst ? nowMs + SHOP_V2_SPARK_REREAD_MS : nowMs, SPARK_ROWS_PER_RUN),
  );
  if (isFirst) {
    for (const paymentId of new Set(rows.map((row) => row.paymentId))) {
      const payment = await v2.shop.store.transaction((tx) => tx.getPayment(paymentId));
      watchSpark(
        v2,
        payment!,
        rows.filter((row) => row.paymentId === paymentId),
      );
    }
    resumed.add(v2);
  }
  const due = rows.filter((row) => row.nextTryAt!.getTime() <= nowMs);
  const decided = await rereadSpark(v2, due, SPARK_READS_PER_RUN);
  if (!isFirst) {
    logMissed(decided);
  }
}
