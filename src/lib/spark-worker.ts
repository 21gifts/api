/**
 * Background worker that confirms Spark-paid zap invoices.
 *
 * Every tick it asks the Spark coordinator about the open Spark invoices
 * issued in the last {@link SPARK_INVOICE_WINDOW_MS}. For each one reported
 * `FINALIZED` it signs a kind 9735 receipt for the zap invoice with the
 * receiver's receipt key and feeds it into the receipt ingest. Once that
 * receipt is credited it publishes it to the relays named in the zap request
 * and marks the row settled; a payment hash already owned by another receipt
 * settles the row without publishing.
 *
 * A row that left that window while it was paid but never credited is found
 * again by a bounded pass over the older open rows
 * ({@link SPARK_RECOVERY_PAGE} rows per {@link SPARK_RECOVERY_INTERVAL_MS},
 * issued within the last {@link SPARK_RECOVERY_MAX_AGE_MS}):
 * when a stored outgoing transfer of the payer names the invoice, the worker
 * asks the coordinator about it once more, and `FINALIZED` stays the only
 * proof of payment. A receipt the ingest keeps refusing is tried again with
 * growing delays and given up after {@link SPARK_RECEIPT_MAX_REFUSALS} refusals.
 *
 * The same tick watches the member Spark invoices of `POST /pay/:username/invoice`:
 * one reported `FINALIZED` gets the "You received N sats" push through
 * `notifyPaymentReceived`, keyed by the SHA-256 of the invoice string. A push
 * claim is a lease, and a member row whose payment is confirmed finalized is
 * kept and retried until its push call returned or its retry window ended.
 *
 * A boot with a database but without free in-app payments does not run the
 * worker; {@link startMemberSparkInvoicePrune} still deletes the expired
 * member rows stored while the feature was on.
 */

import { createHash } from 'node:crypto';
import { bech32m, hex } from '@scure/base';
import type { FreePaymentsConfig } from '@/lib/config';
import { errorLogFields, logEvent } from '@/lib/log';
import type { FetchFn } from '@/lib/lnurlp';
import type { MessageStore } from '@/lib/message-store';
import type { NostrPublisher } from '@/lib/nostr/publish';
import type { NostrEventFrame } from '@/lib/nostr/query';
import { buildZapReceipt, zapReceiptSecretKey } from '@/lib/nostr/zap-receipt';
import type { PaymentReceived, PaymentReceivedOutcome } from '@/lib/payment-received';
import { decodeProto, type ProtoField } from '@/lib/protobuf';
import type { WorkerReceipt } from '@/lib/nostr/zap-index';
import type {
  MemberSparkInvoiceRow,
  SparkInvoiceCursor,
  SparkInvoiceRow,
  SparkInvoiceStore,
} from '@/lib/spark-invoice-store';
import { SPARK_QUERY_LIMIT, querySparkInvoices } from '@/lib/spark-operator';
import {
  holdSparkTransfer,
  sparkTransferUuid,
  type SparkTransferClaims,
} from '@/lib/spark-transfer-claim';

/** Tick interval. */
export const SPARK_WORKER_INTERVAL_MS = 2_000;

/** Only Spark invoices issued this recently are polled. */
export const SPARK_INVOICE_WINDOW_MS = 60 * 60_000;

/** Open rows older than the window that one recovery page reads. */
export const SPARK_RECOVERY_PAGE = 100;

/**
 * Age up to which the recovery pass reads open rows (90 days). It is far above
 * the lifetime of any bill and of any stuck payment seen so far, and it keeps
 * one pass from growing with the table for ever.
 */
export const SPARK_RECOVERY_MAX_AGE_MS = 90 * 24 * 60 * 60_000;

/** Pause between two recovery pages of one pass. */
export const SPARK_RECOVERY_INTERVAL_MS = 10_000;

/** Pause after a recovery pass read its last page, before the next pass starts at the oldest row. */
export const SPARK_RECOVERY_PAUSE_MS = 5 * 60_000;

/** Longest delay before a refused receipt is tried again; the first is one tick, then it doubles. */
export const SPARK_RECEIPT_MAX_DELAY_MS = 5 * 60_000;

/**
 * Refusals after which the worker stops trying a receipt until the process
 * restarts. With the delays above they take longer than the
 * {@link SPARK_INVOICE_WINDOW_MS}.
 */
export const SPARK_RECEIPT_MAX_REFUSALS = 24;

/** Prune interval of {@link startMemberSparkInvoicePrune}. */
export const MEMBER_SPARK_INVOICE_PRUNE_INTERVAL_MS = 60 * 60_000;

/** A length-delimited protobuf field. */
type BytesField = Extract<ProtoField, { wire: 2 }>;

/** Per-relay timeout when publishing a receipt. */
const RECEIPT_PUBLISH_TIMEOUT_MS = 5_000;

/** Collaborators for {@link runSparkInvoiceTick}. */
export interface SparkWorkerDeps {
  /** Issued Spark invoices. */
  store: SparkInvoiceStore;
  /** Receipt key root and coordinator URL. */
  config: FreePaymentsConfig;
  /** Fetch for the coordinator (fake in tests). */
  fetchImpl: FetchFn;
  /** Relay publisher (fake in tests). */
  publisher: NostrPublisher;
  /**
   * Existing receipt ingest for one event; `true` when that receipt is
   * credited. The second argument names the `spark_invoice` row the worker
   * built the receipt from, which no outside receipt has.
   */
  ingest: (event: NostrEventFrame, workerReceipt: WorkerReceipt) => Promise<boolean>;
  /** Payment hash claims written by the receipt ingest. */
  claims: Pick<MessageStore, 'zapPaymentReceiptId'>;
  /** Claims on Spark transfers: a transfer that paid a shop payment credits nothing here. */
  transferClaims: SparkTransferClaims;
  /** The receive push of one paid member invoice (`notifyPaymentReceived` with its stores). */
  notifyPayment: (payment: PaymentReceived) => Promise<PaymentReceivedOutcome>;
  /** Clock in epoch milliseconds. */
  now: () => number;
}

/** What the worker remembers between ticks; it lives as long as the process. */
export interface SparkWorkerState {
  /**
   * Refused receipts by payment hash: how often, when to try again (epoch ms),
   * and the number of the recovery pass in which the row was last read. An
   * entry whose row neither the window nor a whole recovery pass read is
   * dropped at the end of that pass.
   */
  refusals: Map<string, { count: number; retryAt: number; pass: number }>;
  /** Number and position of the recovery pass, and when its next page is due (epoch ms). */
  recovery: { pass: number; after: SparkInvoiceCursor | null; dueAt: number };
}

/** State of a worker that has not run a tick. */
function newSparkWorkerState(): SparkWorkerState {
  return { refusals: new Map(), recovery: { pass: 0, after: null, dueAt: 0 } };
}

/**
 * Count one refusal of a finalized row and plan its next try.
 *
 * The delay starts at {@link SPARK_WORKER_INTERVAL_MS} and doubles up to
 * {@link SPARK_RECEIPT_MAX_DELAY_MS}. At {@link SPARK_RECEIPT_MAX_REFUSALS}
 * the row is not tried again by this process and `spark.receipt.given_up` is
 * logged once.
 *
 * @param deps - Worker collaborators.
 * @param state - Worker state.
 * @param paymentHash - Payment hash of the refused row.
 */
function noteRefusal(deps: SparkWorkerDeps, state: SparkWorkerState, paymentHash: string): void {
  const count = (state.refusals.get(paymentHash)?.count ?? 0) + 1;
  const givenUp = count >= SPARK_RECEIPT_MAX_REFUSALS;
  const delay = Math.min(SPARK_WORKER_INTERVAL_MS * 2 ** (count - 1), SPARK_RECEIPT_MAX_DELAY_MS);
  state.refusals.set(paymentHash, {
    count,
    retryAt: givenUp ? Number.POSITIVE_INFINITY : deps.now() + delay,
    pass: state.recovery.pass,
  });
  if (givenUp) {
    logEvent('spark.receipt.given_up', { paymentHash, refusals: count });
  }
}

/**
 * The rows whose last refusal, if any, is far enough back to try them again.
 * Notes on each refusal entry that its row was read in the current recovery
 * pass, so {@link endRecoveryPass} keeps it.
 *
 * @param state - Worker state.
 * @param rows - Rows just read, from the window or a recovery page.
 * @param now - Clock of the tick in epoch milliseconds.
 * @returns The rows to ask the coordinator about.
 */
function dueRows(
  state: SparkWorkerState,
  rows: readonly SparkInvoiceRow[],
  now: number,
): SparkInvoiceRow[] {
  return rows.filter((row) => {
    const refusal = state.refusals.get(row.paymentHash);
    if (refusal === undefined) {
      return true;
    }
    refusal.pass = state.recovery.pass;
    return refusal.retryAt <= now;
  });
}

/**
 * Close a recovery pass that read its last page: drop the refusals of rows
 * neither the window nor this pass read (settled elsewhere, too old, or without
 * a stored transfer), so the map holds only rows the worker still reads.
 *
 * @param state - Worker state.
 */
function endRecoveryPass(state: SparkWorkerState): void {
  for (const [paymentHash, refusal] of state.refusals) {
    if (refusal.pass !== state.recovery.pass) {
      state.refusals.delete(paymentHash);
    }
  }
  state.recovery.pass += 1;
}

/**
 * When a Spark invoice of this api was first issued: the time in its UUIDv7 ID
 * (`uuidV7`), which a second hand-out does not change.
 *
 * @param invoice - The stored `spark1…` string.
 * @returns Epoch milliseconds, or `null` for a string without such an ID.
 */
function sparkInvoiceIssuedMs(invoice: string): number | null {
  const bytes = (fields: readonly ProtoField[]): Uint8Array | undefined =>
    fields.find((field): field is BytesField => field.field === 2 && field.wire === 2)?.value;
  try {
    const { words } = bech32m.decode(invoice as `${string}1${string}`, false);
    const invoiceFields = bytes(decodeProto(bech32m.fromWords(words)));
    const id = bytes(decodeProto(invoiceFields ?? new Uint8Array()));
    return id?.byteLength === 16 ? Number.parseInt(hex.encode(id.subarray(0, 6)), 16) : null;
  } catch {
    return null;
  }
}

/**
 * Turn one finalized Spark invoice into an ingested and published receipt.
 *
 * The ingest gets the row's payment hash and receiver key next to the
 * receipt, so a payment to a wallet the recipient replaced after the bill was
 * issued is credited, and the creation time of the payer's stored transfer
 * when there is one, so a repayment found later carries the time it was paid.
 *
 * The row is settled when the ingest credited this receipt and it holds the
 * payment hash claim, or when another receipt owns the zap invoice's payment
 * hash (it was paid and credited some other way). Otherwise (for example the LNURL server was briefly unreachable,
 * or crediting failed after the claim) the row stays open and a later tick
 * ingests the same receipt again ({@link noteRefusal} sets when); its id is
 * stable, so a claim it already holds lets that retry complete the credit.
 * The receipt is published only in the first case, so a zap invoice already
 * paid over Lightning does not get a second receipt (a conversation gift that
 * already exists is reported indexed without a claim). Publishing is best effort:
 * when no relay accepts the receipt (or the publisher throws) it logs
 * `spark.receipt.publish_failed`, and the row is still settled because the
 * credit is already done.
 * A receipt the ingest refuses (for example a gift to a fiat credit that is
 * still collecting without a checked amount, `fiat_unchecked`) is neither
 * claimed nor published, so no relay pass can find it either; the row stays
 * open and is retried while it is within {@link SPARK_INVOICE_WINDOW_MS}
 * of issue, and after that by the recovery pass when the payer's transfer is
 * stored, until {@link SPARK_RECEIPT_MAX_REFUSALS} refusals.
 *
 * Before the ingest the row claims its transfer (`holdSparkTransfer`). The
 * claim is committed on its own, because the ingest is more than one
 * transaction: it says which invoice the transfer paid, which stays true when
 * the ingest refuses the receipt, and the repeated try owns it already. When
 * another debt holds the transfer, the row is recorded, nothing is ingested,
 * and this process does not try it again.
 *
 * When the coordinator names no transfer, the ID comes from the payer's stored
 * outgoing transfer (`sentTransferId`). Without one the row is refused only
 * for a shop payment over the same sats to the same wallet that claimed since
 * the invoice was first issued ({@link sparkInvoiceIssuedMs}), and it is tried
 * again like a refused receipt, because the stored transfer can still arrive.
 *
 * @param deps - Worker collaborators.
 * @param state - Worker state; a refusal is counted there and a settled row leaves it.
 * @param row - The open row.
 * @param transferId - Paying transfer id, or `null`.
 */
async function settleRow(
  deps: SparkWorkerDeps,
  state: SparkWorkerState,
  row: SparkInvoiceRow,
  transferId: string | null,
): Promise<void> {
  const built = buildZapReceipt({
    secretKey: zapReceiptSecretKey(deps.config.zapNsec, row.receiverPubkey),
    bolt11: row.bolt11,
    zapRequestJson: row.zapRequest,
  });
  if (built === null) {
    logEvent('spark.receipt.invalid', { paymentHash: row.paymentHash });
    noteRefusal(deps, state, row.paymentHash);
    return;
  }
  const paidBy =
    transferId ??
    sparkTransferUuid(await deps.store.sentTransferId(row.paymentHash))?.replaceAll('-', '') ??
    null;
  const held = await holdSparkTransfer(deps.transferClaims, {
    debt: 'zap',
    debtRef: row.paymentHash,
    transferId: paidBy,
    receiverPubkey: row.receiverPubkey,
    amountSats: row.amountSats,
    // Not `createdAt`, which moves when the bill is handed out again.
    sinceMs: sparkInvoiceIssuedMs(row.invoice) ?? deps.now() - SPARK_RECOVERY_MAX_AGE_MS,
    nowMs: deps.now(),
  });
  if (!held && paidBy === null) {
    noteRefusal(deps, state, row.paymentHash);
    return;
  }
  if (!held) {
    state.refusals.set(row.paymentHash, {
      count: SPARK_RECEIPT_MAX_REFUSALS,
      retryAt: Number.POSITIVE_INFINITY,
      pass: state.recovery.pass,
    });
    return;
  }
  const credited = await deps.ingest(built.event, {
    paymentHash: row.paymentHash,
    receiverPubkey: row.receiverPubkey,
    paidAt: await deps.store.sentAt(row.paymentHash),
  });
  const owner = await deps.claims.zapPaymentReceiptId(row.paymentHash);
  const ownsClaim = owner === built.event.id;
  if (owner === undefined || (ownsClaim && !credited)) {
    logEvent('spark.receipt.not_credited', { paymentHash: row.paymentHash });
    noteRefusal(deps, state, row.paymentHash);
    return;
  }
  state.refusals.delete(row.paymentHash);
  if (ownsClaim && built.relays.length > 0) {
    let accepted = false;
    try {
      const acks = await deps.publisher.publish(
        built.event as unknown as Record<string, unknown>,
        built.relays,
        RECEIPT_PUBLISH_TIMEOUT_MS,
      );
      accepted = acks.some((ack) => ack.ok);
    } catch {
      accepted = false;
    }
    if (!accepted) {
      logEvent('spark.receipt.publish_failed', { paymentHash: row.paymentHash });
    }
  }
  if (await deps.store.markSettled(row.paymentHash, paidBy, built.event.id)) {
    logEvent('spark.invoice.settled', { paymentHash: row.paymentHash });
  }
}

/** Payment key of a member invoice: the SHA-256 hex of its string. */
function memberInvoiceKey(row: MemberSparkInvoiceRow): string {
  return createHash('sha256').update(row.invoice, 'utf8').digest('hex');
}

/**
 * A member invoice was reported finalized: claim its transfer, then push for
 * it. A transfer another debt holds is recorded and pushed for nobody. A row
 * due for a retry does not come here: it holds its transfer already.
 *
 * @param deps - Worker collaborators.
 * @param row - The open member row.
 * @param transferId - Paying transfer id, or `null`.
 */
async function settleMemberRow(
  deps: SparkWorkerDeps,
  row: MemberSparkInvoiceRow,
  transferId: string | null,
): Promise<void> {
  const held = await holdSparkTransfer(deps.transferClaims, {
    debt: 'member_invoice',
    debtRef: memberInvoiceKey(row),
    transferId,
    receiverPubkey: row.receiverPubkey,
    amountSats: row.amountSats,
    sinceMs: row.createdAt.getTime(),
    nowMs: deps.now(),
  });
  if (held) {
    await notifyMemberRow(deps, row);
  }
}

/**
 * Claim one member invoice whose payment is confirmed finalized, then push for it.
 *
 * The coordinator call can take a while, so the row is claimed with a fresh
 * clock reading first: only a row that still exists and either is `open` and
 * unexpired (it may have been deleted at the cap or pruned meanwhile) or is
 * due for a retry moves to `notified` with that claim time, and only that
 * claim leads to a push. The push goes through `notifyPaymentReceived` with no
 * zap request and the SHA-256 hex of the invoice string as its payment key, so
 * the once-per-payment claim holds across ticks and restarts. Every outcome
 * logs `payment_received` with that outcome and then clears the claim time
 * (`completeMemberNotified`; a failure there logs
 * `payment_received.complete_failed`, and the row is retried once the lease
 * ends). A rejecting call logs `payment_received.failed` and hands the row
 * back to `open` with its claim time kept, so the next tick retries it
 * (`releaseMemberNotified`; a failure there logs
 * `payment_received.release_failed`). A claim whose push call never returned
 * or whose hand-back failed is claimed again once
 * `MEMBER_SPARK_CLAIM_LEASE_MS` has passed.
 *
 * @param deps - Worker collaborators.
 * @param row - The member row as listed before the coordinator call, or a row due for a retry.
 */
async function notifyMemberRow(deps: SparkWorkerDeps, row: MemberSparkInvoiceRow): Promise<void> {
  const claimedAt = new Date(deps.now());
  if (!(await deps.store.claimMemberNotified(row.invoice, claimedAt))) {
    return;
  }
  let outcome: PaymentReceivedOutcome;
  try {
    outcome = await deps.notifyPayment({
      paymentHash: memberInvoiceKey(row),
      userPubkey: row.receiverPubkey,
      amountSats: row.amountSats,
      zapRequest: null,
    });
  } catch (error) {
    logEvent('payment_received.failed', { kind: row.kind, ...errorLogFields(error) });
    try {
      await deps.store.releaseMemberNotified(row.invoice, claimedAt);
    } catch (releaseError) {
      logEvent('payment_received.release_failed', {
        kind: row.kind,
        ...errorLogFields(releaseError),
      });
    }
    return;
  }
  logEvent('payment_received', { outcome, kind: row.kind });
  try {
    await deps.store.completeMemberNotified(row.invoice, claimedAt);
  } catch (error) {
    logEvent('payment_received.complete_failed', { kind: row.kind, ...errorLogFields(error) });
  }
}

/**
 * Ask the coordinator about `rows` in batches of {@link SPARK_QUERY_LIMIT}
 * and hand each row reported `finalized` to `onFinalized`, once.
 *
 * A failed batch logs `spark.query.failed` and the next batch still runs.
 * `not_found`, `pending`, `returned`, `mismatched`, and unknown statuses are
 * skipped.
 *
 * @param deps - Worker collaborators.
 * @param rows - Rows to poll.
 * @param onFinalized - Handler of a finalized row and its transfer id.
 * @returns Resolves when every batch has been handled.
 */
async function pollFinalized<Row extends { invoice: string }>(
  deps: SparkWorkerDeps,
  rows: readonly Row[],
  onFinalized: (row: Row, transferId: string | null) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += SPARK_QUERY_LIMIT) {
    const batch = rows.slice(i, i + SPARK_QUERY_LIMIT);
    const result = await querySparkInvoices(
      deps.config.operatorUrl,
      deps.fetchImpl,
      batch.map((row) => row.invoice),
    );
    if (!result.ok) {
      logEvent('spark.query.failed', {
        reason: result.reason,
        ...(result.reason === 'grpc' ? { grpcStatus: result.grpcStatus } : {}),
      });
      continue;
    }
    const byInvoice = new Map(batch.map((row) => [row.invoice, row]));
    for (const state of result.invoices) {
      const row = byInvoice.get(state.invoice);
      if (state.status !== 'finalized' || row === undefined) {
        continue;
      }
      byInvoice.delete(state.invoice);
      await onFinalized(row, state.transferId);
    }
  }
}

/**
 * Read one page of the open rows that left the window and settle the paid ones.
 *
 * Runs at most once per {@link SPARK_RECOVERY_INTERVAL_MS} and reads at most
 * {@link SPARK_RECOVERY_PAGE} open rows (`listSentBefore`) issued within the
 * last {@link SPARK_RECOVERY_MAX_AGE_MS}. Only rows whose
 * invoice a stored outgoing transfer of the payer names are asked about, and
 * only `finalized` settles one, through the same {@link settleRow} as in the
 * window: the payment hash is claimed once and a settled row is no longer
 * `open`, so a repeated pass credits nothing twice. After the last page the
 * pass starts again at the oldest row {@link SPARK_RECOVERY_PAUSE_MS} later.
 * The position moves before the page is handled, so one failing row does not
 * hold back the others. A failure logs `spark.recovery.failed` and is not
 * propagated.
 *
 * @param deps - Worker collaborators.
 * @param state - Worker state with the position of the pass.
 * @param now - Clock of the tick in epoch milliseconds.
 */
async function recoverSentRows(
  deps: SparkWorkerDeps,
  state: SparkWorkerState,
  now: number,
): Promise<void> {
  if (now < state.recovery.dueAt) {
    return;
  }
  state.recovery.dueAt = now + SPARK_RECOVERY_INTERVAL_MS;
  try {
    const page = await deps.store.listSentBefore(
      new Date(now - SPARK_RECOVERY_MAX_AGE_MS),
      new Date(now - SPARK_INVOICE_WINDOW_MS),
      state.recovery.after,
      SPARK_RECOVERY_PAGE,
    );
    const due = dueRows(state, page.rows, now);
    state.recovery.after = page.next;
    if (page.next === null) {
      state.recovery.dueAt = now + SPARK_RECOVERY_PAUSE_MS;
      endRecoveryPass(state);
    }
    await pollFinalized(deps, due, (row, transferId) => settleRow(deps, state, row, transferId));
  } catch (error) {
    logEvent('spark.recovery.failed', errorLogFields(error));
  }
}

/**
 * Poll the coordinator once for every open Spark invoice in the window, then
 * for every open member invoice, then run the recovery pass when it is due.
 *
 * Zap rows issued in the last {@link SPARK_INVOICE_WINDOW_MS} are settled
 * when `finalized`; a second receipt for the same payment hash is a no-op in
 * the ingest (the payment hash is claimed once). A row whose receipt was
 * refused is left out until its next try is due. Member rows whose
 * `expiresAt` has passed are deleted first, so an unpaid member invoice is
 * never pushed for after its window; a row whose payment was already
 * confirmed finalized but whose push has not succeeded is kept until
 * `MEMBER_SPARK_PUSH_RETRY_MS` after `expiresAt`. Those rows, when due
 * (`listRetryMember`), are claimed and pushed again without asking the
 * coordinator. Then an open, unclaimed one reported `finalized` gets one push
 * when it is still open and unexpired after the coordinator call. Rows
 * reported in any other status stay open.
 *
 * @param deps - Worker collaborators.
 * @param state - What the worker remembers between ticks (default: a fresh state).
 * @returns Resolves when every batch has been handled.
 * @throws Propagates store failures, except those of the recovery pass.
 */
export async function runSparkInvoiceTick(
  deps: SparkWorkerDeps,
  state: SparkWorkerState = newSparkWorkerState(),
): Promise<void> {
  const now = deps.now();
  const rows = await deps.store.listOpen(new Date(now - SPARK_INVOICE_WINDOW_MS));
  await pollFinalized(deps, dueRows(state, rows, now), (row, transferId) =>
    settleRow(deps, state, row, transferId),
  );
  await deps.store.pruneMember(new Date(now));
  for (const row of await deps.store.listRetryMember(new Date(now))) {
    await notifyMemberRow(deps, row);
  }
  const members = await deps.store.listOpenMember(new Date(now));
  await pollFinalized(deps, members, (row, transferId) => settleMemberRow(deps, row, transferId));
  await recoverSentRows(deps, state, now);
}

/**
 * Start the worker: one tick now, then one every `intervalMs`.
 *
 * A tick does not start while the previous one is still running. A rejecting
 * tick logs `spark.worker.tick.failed`.
 *
 * @param deps - Worker collaborators.
 * @param intervalMs - Tick period (default {@link SPARK_WORKER_INTERVAL_MS}).
 * @returns Stop handle.
 */
export function startSparkInvoiceWorker(
  deps: SparkWorkerDeps,
  intervalMs: number = SPARK_WORKER_INTERVAL_MS,
): { stop: () => void } {
  let running = false;
  const state = newSparkWorkerState();
  const tick = (): void => {
    if (running) {
      return;
    }
    running = true;
    void runSparkInvoiceTick(deps, state)
      .catch((error: unknown) => {
        logEvent('spark.worker.tick.failed', errorLogFields(error));
      })
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}

/**
 * Delete expired member Spark invoices now and then every `intervalMs`,
 * without asking the coordinator.
 *
 * The entry point starts it on a boot with a database whose Spark invoice
 * worker is off (free in-app payments or the LNURL server not configured), so
 * rows stored while the feature was on are still deleted once `expiresAt`
 * passes. A prune does not start while the previous one is still running. A
 * rejecting prune logs `spark.member_invoice.prune_failed`.
 *
 * @param deps - The store and the clock in epoch milliseconds.
 * @param intervalMs - Prune period (default {@link MEMBER_SPARK_INVOICE_PRUNE_INTERVAL_MS}).
 * @returns Stop handle.
 */
export function startMemberSparkInvoicePrune(
  deps: { store: Pick<SparkInvoiceStore, 'pruneMember'>; now: () => number },
  intervalMs: number = MEMBER_SPARK_INVOICE_PRUNE_INTERVAL_MS,
): { stop: () => void } {
  let running = false;
  const prune = (): void => {
    if (running) {
      return;
    }
    running = true;
    void deps.store
      .pruneMember(new Date(deps.now()))
      .catch((error: unknown) => {
        logEvent('spark.member_invoice.prune_failed', errorLogFields(error));
      })
      .finally(() => {
        running = false;
      });
  };
  prune();
  const timer = setInterval(prune, intervalMs);
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
