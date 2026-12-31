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
import { logEvent } from '@/lib/log';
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
  repeatedShopV2Key,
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
/** Unseen Spark transfer IDs stored per quote. */
export const SHOP_V2_MAX_SPARK_REPORTS = 4;
/** Time between two safety-net reads of an undecided Spark transfer. */
export const SHOP_V2_SPARK_REREAD_MS = 60_000;
/** Spark transfers one safety-net run reads. */
const SPARK_READS_PER_RUN = 4;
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

/** Keys of a proof request that may appear once. */
const PROOF_KEYS = ['quote', 'method', 'asset', 'tx', 'hex', 'userOp', 'sender'] as const;
/** The proof kinds of the v2 text. */
const PROOF_KINDS = ['tx', 'hex', 'userOp', 'sender'] as const;

/** The decision about a proof. */
type Verdict = { kind: 'accepted'; txId: string } | { kind: 'pending' } | { kind: 'rejected' };

/**
 * The verdict of a stored EVM proof.
 *
 * @param proof - Stored proof.
 * @returns Accepted, still undecided, or rejected.
 */
function evmVerdict(proof: ShopProof): Verdict {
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
 * `GET /lnurlp/tx/:username` for a v2 quote. The version is taken from the
 * quote: a v1 quote, and a request without `quote`, is left to v1.
 *
 * @param v2 - Service.
 * @param account - The username's account.
 * @param query - All query values.
 * @param overLimit - `true` when the rate limiter refused the request; only a
 *   recorded result answers then.
 * @returns The v2 response, or `null` when v1 answers the request.
 */
export async function handleShopProofV2(
  v2: ShopPaymentsV2,
  account: Account,
  query: ShopV2Query,
  overLimit: boolean,
): Promise<Response | null> {
  const deadlineMs = v2.shop.deps.now() + SHOP_V2_PROOF_BUDGET_MS;
  const rawQuote = query['quote']?.[0];
  if (rawQuote === undefined) {
    return null;
  }
  const quoteId = normalizeUuid(rawQuote);
  const context = quoteId === null ? null : await shopProofContext(v2.shop, quoteId);
  const details =
    context === null
      ? null
      : await v2.shop.store.transaction((tx) => tx.getDetails(context.quote.id));
  if (context !== null && details === null) {
    return null;
  }
  const limited = (): Response =>
    shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS });
  const repeated = repeatedShopV2Key(query, PROOF_KEYS);
  if (repeated !== null) {
    return overLimit ? limited() : shopV2Error('INVALID_REQUEST', { field: repeated });
  }
  if (context === null || details === null || context.payment.accountId !== account.id) {
    return overLimit ? limited() : shopV2Error('QUOTE_EXPIRED');
  }
  const invalid = invalidProofField(query, details);
  if (invalid !== null) {
    return overLimit ? limited() : shopV2Error('INVALID_REQUEST', { field: invalid });
  }
  return details.method === 'Spark'
    ? sparkProof(v2, context, details, query['tx']![0]!, overLimit ? null : deadlineMs)
    : evmProof(v2, context, details, query, overLimit ? null : deadlineMs);
}

/**
 * The parameter at fault of a proof request whose keys appear once: a method
 * or asset that is not the details', no or more than one proof kind, a kind
 * the details do not accept, or a malformed value.
 *
 * @param query - All query values.
 * @param details - The details the quote names.
 * @returns The parameter, or `null` when the request is well formed.
 */
function invalidProofField(query: ShopV2Query, details: ShopDetails): string | null {
  for (const key of ['method', 'asset'] as const) {
    if (query[key]?.[0]?.toLowerCase() !== details[key].toLowerCase()) {
      return key;
    }
  }
  const kinds = PROOF_KINDS.filter((kind) => query[kind] !== undefined);
  const kind = kinds[0] ?? 'tx';
  if (kinds.length !== 1) {
    return kinds[1] ?? kind;
  }
  const value = query[kind]![0]!;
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
 * A proof of an EVM method. A recorded result wins over every other rule; a
 * hash is accepted until the proof window ends, a `hex` transaction only when
 * the api received it before `expiryDate`. A signed transaction is not
 * broadcast once the payment is paid, ended, or being paid another way.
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
  const stored = await findRepeat(shop, context, method.chainId, form, details.asset);
  if (stored !== null) {
    const row =
      url === undefined || deadlineMs === null
        ? stored
        : await bringForward(shop, stored, url, deadlineMs);
    return answer(v2, details.id, evmVerdict(row));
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
  const nowMs = shop.deps.now();
  const expiresMs = details.expiresAt.getTime();
  if (
    nowMs >= expiresMs + SHOP_V2_PROOF_WINDOW_MS ||
    (form.kind === 'hex' && lookup === null && nowMs >= expiresMs)
  ) {
    return shopV2Error('QUOTE_EXPIRED');
  }
  if (
    form.kind === 'hex' &&
    (await shop.store.transaction(async (tx) => {
      const payment = await tx.getPayment(context.payment.id);
      return payment?.status !== 'open' || (await paymentSeen(tx, payment.id));
    }))
  ) {
    await recordHash(v2, context, details, method.chainId, form.hash, true);
    return answer(v2, details.id, { kind: 'rejected' });
  }
  if (url === undefined) {
    await recordHash(v2, context, details, method.chainId, form.hash, false);
    return answer(v2, details.id, { kind: 'pending' });
  }
  const outcome = await newEvmProof(shop, context, method, details.asset, form, url, deadlineMs);
  switch (outcome.kind) {
    case 'proof': {
      const verdict = evmVerdict(outcome.proof);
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
 * When the safety net reads an undecided transfer next.
 *
 * @param giveUpAt - End of the proof window.
 * @param settling - Whether the transfer was seen.
 * @param nowMs - Clock.
 * @returns The instant, or `null` when it is no longer read.
 */
function nextSparkRead(giveUpAt: Date, settling: boolean, nowMs: number): Date | null {
  const endMs = giveUpAt.getTime() + (settling ? SPARK_SETTLING_LIMIT_MS : 0);
  return nowMs >= endMs ? null : new Date(Math.min(nowMs + SHOP_V2_SPARK_REREAD_MS, endMs));
}

/**
 * Apply one read of a Spark transfer to the proof of a details quote, under
 * the account, charge, and payment locks, once: an accepted transfer pays the
 * payment and its till charge, or is recorded as a second receipt when the
 * payment was already paid.
 *
 * @param v2 - Service.
 * @param details - The details the wallet named.
 * @param transferId - Transfer ID, lowercase.
 * @param lookup - What the read found.
 * @returns The stored proof, or `null` when nothing was stored.
 * @throws When the payment kept moving between accounts; the wallet repeats.
 */
function applySparkLookup(
  v2: ShopPaymentsV2,
  details: ShopDetails,
  transferId: string,
  lookup: ShopSparkLookup,
): Promise<ShopSparkProof | null> {
  return v2.shop.store.transaction(async (tx) => {
    const locked = await lockPaymentAndCharge(tx, await tx.getPayment(details.paymentId));
    if (locked === null) {
      throw new Error('Shop payment moved during its Spark proof');
    }
    const { payment, charge } = locked;
    const nowMs = v2.shop.deps.now();
    const ofQuote = (await tx.sparkProofsOf(payment.id)).filter(
      (row) => row.quoteId === details.id,
    );
    const known = ofQuote.find((row) => row.transferId === transferId);
    if (known !== undefined && known.resolvedAt !== null) {
      return known;
    }
    // A rejected quote takes no further transfer; one reported before is still decided.
    const refused = ofQuote.find((row) => row.status === 'rejected');
    if (known === undefined && refused !== undefined) {
      return refused;
    }
    const transfer =
      lookup.kind === 'found' && lookup.transfer.createdAt !== null
        ? { ...lookup.transfer, createdAt: lookup.transfer.createdAt }
        : null;
    if (known === undefined && transfer === null && ofQuote.length >= SHOP_V2_MAX_SPARK_REPORTS) {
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
    };
    if (known === undefined) {
      await tx.insertSparkProof(row);
    }
    const others = (await tx.sparkProofsFor(transferId)).filter((other) => other.id !== row.id);
    const used = others.some((other) => other.status === 'accepted');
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
    if (rejection === null) {
      const accepted = await tx.updateSparkProof(row.id, {
        status: 'accepted',
        nextTryAt: null,
        resolvedAt: new Date(nowMs),
      });
      if (accepted !== null && accepted !== 'conflict') {
        await receiveSpark(tx, v2, { payment, charge }, accepted, nowMs);
        return accepted;
      }
    }
    const reason = rejection ?? 'used';
    await tx.closeDetails(details.id, nowMs);
    logEvent('shop.spark.rejected', { paymentId: payment.id, sparkProofId: row.id, reason });
    const patch = {
      status: 'rejected',
      reason,
      nextTryAt: null,
      resolvedAt: new Date(nowMs),
    } as const;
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
 * The shop holds the sats of an accepted transfer: pay the payment, or record
 * them when it was already paid or closed.
 *
 * @param tx - Transaction with the locks of `markPaymentPaid`.
 * @param v2 - Service.
 * @param locked - The payment and its charge.
 * @param proof - The accepted proof.
 * @param nowMs - Clock.
 */
async function receiveSpark(
  tx: ShopTx,
  v2: ShopPaymentsV2,
  locked: NonNullable<Awaited<ReturnType<typeof lockPaymentAndCharge>>>,
  proof: ShopSparkProof,
  nowMs: number,
): Promise<void> {
  const { payment, charge } = locked;
  const ids = { paymentId: payment.id, sparkProofId: proof.id };
  logEvent('shop.spark.accepted', ids);
  if (payment.status === 'paid') {
    await recordSecondReceipt(
      tx,
      payment,
      { id: v2.shop.newId(), kind: 'spark', ref: proof.transferId },
      nowMs,
    );
    return;
  }
  if (
    (await markPaymentPaid(tx, payment, nowMs, { before: charge, marked: false }, 'spark')) === null
  ) {
    // The payment is closed: the accepted proof row is the record of the sats.
    logEvent('shop.alert.late_deposit', ids);
  }
}

/**
 * Read a transfer of the payment's wallet and apply what was found.
 *
 * @param v2 - Service.
 * @param payment - The payment.
 * @param details - The details the wallet named.
 * @param transferId - Transfer ID, lowercase.
 * @param deadlineMs - Deadline of the read.
 * @returns The stored proof, or `null` when nothing was stored.
 */
async function readSpark(
  v2: ShopPaymentsV2,
  payment: ShopPayment,
  details: ShopDetails,
  transferId: string,
  deadlineMs: number,
): Promise<ShopSparkProof | null> {
  const [first] = (await v2.shop.store.transaction((tx) => tx.detailsOf(payment.id))).filter(
    (row) => row.method === 'Spark',
  );
  const from = first ?? details;
  const lookup = await v2.spark.find(
    payment.walletPubkey!,
    transferId,
    new Date(from.createdAt.getTime() - SPARK_LOOKBACK_MS),
    deadlineMs,
  );
  return applySparkLookup(v2, details, transferId, lookup);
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
 * @returns The response.
 */
async function sparkProof(
  v2: ShopPaymentsV2,
  context: ShopProofContext,
  details: ShopDetails,
  rawTransferId: string,
  deadlineMs: number | null,
): Promise<Response> {
  const transferId = normalizeUuid(rawTransferId)!;
  const ofQuote = (
    await v2.shop.store.transaction((tx) => tx.sparkProofsOf(context.payment.id))
  ).filter((row) => row.quoteId === details.id);
  const known = ofQuote.find((row) => row.transferId === transferId);
  const decided = known ?? ofQuote.find((row) => row.status === 'rejected');
  if (decided !== undefined && decided.resolvedAt !== null) {
    return answer(v2, details.id, sparkVerdict(decided));
  }
  if (deadlineMs === null) {
    return shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS });
  }
  if (
    known?.status !== 'settling' &&
    v2.shop.deps.now() >= details.expiresAt.getTime() + SHOP_V2_PROOF_WINDOW_MS
  ) {
    return shopV2Error('QUOTE_EXPIRED');
  }
  return answer(
    v2,
    details.id,
    sparkVerdict(await readSpark(v2, context.payment, details, transferId, deadlineMs)),
  );
}

/**
 * Read one undecided Spark proof again.
 *
 * @param v2 - Service.
 * @param row - The proof.
 * @returns The proof afterwards.
 */
async function rereadSpark(
  v2: ShopPaymentsV2,
  row: ShopSparkProof,
): Promise<ShopSparkProof | null> {
  const loaded = await v2.shop.store.transaction(async (tx) => ({
    payment: await tx.getPayment(row.paymentId),
    details: await tx.getDetails(row.quoteId),
  }));
  /* v8 ignore next 3 -- both are foreign keys of the proof */
  if (loaded.payment === null || loaded.details === null) {
    return null;
  }
  return readSpark(
    v2,
    loaded.payment,
    loaded.details,
    row.transferId,
    v2.shop.deps.now() + SPARK_READ_TIMEOUT_MS,
  );
}

/**
 * The wallet transfer worker stored a transfer: when it is one a wallet
 * reported and that is still undecided, decide it now.
 *
 * @param v2 - Service.
 * @param transferId - Transfer ID.
 * @returns Resolves when every undecided proof of it was read.
 */
export async function shopSparkTransferSeen(v2: ShopPaymentsV2, transferId: string): Promise<void> {
  const id = transferId.toLowerCase();
  const rows = await v2.shop.store.transaction((tx) => tx.sparkProofsFor(id));
  for (const row of rows.filter((proof) => proof.resolvedAt === null)) {
    await rereadSpark(v2, row);
  }
}

/**
 * Safety net: read Spark transfers again that a wallet reported and that are
 * still undecided. The wallet's own repeat, or the stored transfer, should
 * have brought the result; a transfer decided here logs
 * `shop.defect.spark_proof_missed`.
 *
 * @param v2 - Service.
 * @returns Resolves when the due proofs were read.
 * @throws Propagates store failures.
 */
export async function rereadShopSparkProofs(v2: ShopPaymentsV2): Promise<void> {
  const due = await v2.shop.store.transaction((tx) =>
    tx.dueSparkProofs(v2.shop.deps.now(), SPARK_READS_PER_RUN),
  );
  for (const row of due) {
    const after = await rereadSpark(v2, row);
    if (after?.resolvedAt instanceof Date) {
      logEvent('shop.defect.spark_proof_missed', {
        paymentId: row.paymentId,
        sparkProofId: row.id,
        status: after.status,
      });
    }
  }
}
