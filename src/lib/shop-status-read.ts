/**
 * What a status request of OpenCryptoPay v2 and a new connection of the payment
 * page ask the sources themselves (`docs/shop-stablecoin-payment.md`, v2 status
 * and Payment events). The LNURL server's notice and Orchestra's event stream
 * are the events of a payment, and each can be lost; the request that waits for
 * the result is then the next event, so it does not answer from the store alone.
 *
 * The requests of one container share one read per payment. Every call has the
 * time limit of the watcher's calls.
 */

import { errorLogFields, logEvent } from '@/lib/log';
import { verifyLightningPayment } from '@/lib/pos-paid-worker';
import { SHOP_HISTORY_INTERVAL_MS, dfxPaymentStatus, type ShopPayments } from '@/lib/shop-payment';
import { followsOrderStatus, type ShopPayment, type ShopProof } from '@/lib/shop-payment-store';
import {
  SHOP_WORKER_CALL_TIMEOUT_MS,
  readOrderStatus,
  readPaymentOrders,
} from '@/lib/shop-payment-worker';

/** Pause after a settlement read of a payment; a status request in it gets the result of that read. */
export const SHOP_STATUS_REST_MS = 2_000;
/**
 * Order reads requests may cause within {@link SHOP_HISTORY_INTERVAL_MS}: at
 * most 12 of the 50 Orchestra reads per minute. The watcher's duties take up to
 * 30, and the rest is for the events.
 */
export const SHOP_STATUS_ORDER_READS = 2;
/** Longest pause before a read that failed is repeated for an open page (the first one is 2 s). */
const RETRY_MAX_PAUSE_MS = 10_000;

/** The source of an order that is not known yet: Orchestra's history of the payment. */
const HISTORY = 'history';
/** A queued order read found nothing to ask any more, or nobody who waits for it. */
const NOTHING = '';

/** A pending payment and its proofs. */
interface PendingPayment {
  payment: ShopPayment;
  proofs: readonly ShopProof[];
}

/** What this process keeps per service about the reads requests cause. */
interface StatusReads {
  /** The settlement read of a payment that requests share; `false` when it failed. */
  running: Map<string, Promise<boolean>>;
  /**
   * The last settlement read of a payment: when it ended, and when it began if
   * the LNURL server answered it (`null` otherwise).
   */
  settled: Map<string, { endedMs: number; answeredFromMs: number | null }>;
  /** When the last order read of a payment began, by payment. */
  orders: Map<string, number>;
  /**
   * The order read of a payment that runs or waits for its turn: the source it
   * read, or `null` when that did not answer.
   */
  orderRuns: Map<string, Promise<string | null>>;
  /** When the last order reads of all payments began, oldest first. */
  places: number[];
  /** The order reads that wait for a place, one after the other. */
  queue: Promise<void>;
  /** How many of them wait. */
  waiting: number;
  /** The open pages that compare a payment, by payment; each signal is aborted once its page left. */
  pages: Map<string, Set<AbortSignal>>;
}

const statusReads = new WeakMap<ShopPayments, StatusReads>();

/**
 * The reads of a service.
 *
 * @param shop - Service.
 * @returns Its state, made on first use.
 */
function statusReadsOf(shop: ShopPayments): StatusReads {
  let reads = statusReads.get(shop);
  if (reads === undefined) {
    reads = {
      running: new Map(),
      settled: new Map(),
      orders: new Map(),
      orderRuns: new Map(),
      places: [],
      queue: Promise.resolve(),
      waiting: 0,
      pages: new Map(),
    };
    statusReads.set(shop, reads);
  }
  return reads;
}

/**
 * Forget every read that is older than its pause.
 *
 * @param kept - Reads by payment.
 * @param atMs - When such a read was.
 * @param beforeMs - The pause of a read before this instant is over.
 */
function forget<T>(kept: Map<string, T>, atMs: (read: T) => number, beforeMs: number): void {
  for (const [paymentId, read] of kept) {
    if (atMs(read) <= beforeMs) {
      kept.delete(paymentId);
    }
  }
}

/**
 * Forget every settlement read whose rest is over.
 *
 * @param reads - State of the service.
 * @param nowMs - Clock.
 */
function forgetSettled(reads: StatusReads, nowMs: number): void {
  forget(reads.settled, ({ endedMs }) => endedMs, nowMs - SHOP_STATUS_REST_MS);
}

/**
 * A failed read is logged; a status request then answers from the store.
 *
 * @param paymentId - The payment.
 * @param read - The read.
 * @param failed - The result of a read that failed.
 * @returns The result of the read.
 */
async function logged<T>(paymentId: string, read: Promise<T>, failed: T): Promise<T> {
  try {
    return await read;
  } catch (error) {
    logEvent('shop.status.read_failed', { paymentId, ...errorLogFields(error) });
    return failed;
  }
}

/**
 * Take part in the read of a payment that runs, or start one.
 *
 * @param runs - Running reads by payment.
 * @param paymentId - The payment.
 * @param start - Starts the read; it never rejects.
 * @returns The shared read.
 */
function shared<T>(
  runs: Map<string, Promise<T>>,
  paymentId: string,
  start: () => Promise<T>,
): Promise<T> {
  const known = runs.get(paymentId);
  if (known !== undefined) {
    return known;
  }
  const started = start().finally(() => runs.delete(paymentId));
  runs.set(paymentId, started);
  return started;
}

/**
 * The payment while a source can still change it.
 *
 * @param shop - Service.
 * @param paymentId - The payment.
 * @returns The payment and its proofs, or `null` when it is final or unknown.
 */
async function pendingPayment(
  shop: ShopPayments,
  paymentId: string,
): Promise<PendingPayment | null> {
  const { payment, proofs } = await shop.store.transaction(async (tx) => ({
    payment: await tx.getPayment(paymentId),
    proofs: await tx.proofsOf(paymentId),
  }));
  return payment === null || dfxPaymentStatus(payment) !== 'Pending' ? null : { payment, proofs };
}

/**
 * Ask the LNURL server whether the payment's BOLT11 settled, and apply it as
 * the settlement duty does. The duty's own schedule stays as it is. When the
 * notice does not follow either, `shop.defect.notice_missed` is logged.
 *
 * @param shop - Service.
 * @param payment - The payment.
 * @returns `false` when the LNURL server did not answer.
 */
async function readSettlement(shop: ShopPayments, payment: ShopPayment): Promise<boolean> {
  const { lnurlServer, fetchImpl, now } = shop.deps;
  const outcome = await verifyLightningPayment(
    lnurlServer,
    fetchImpl,
    payment.paymentHash,
    SHOP_WORKER_CALL_TIMEOUT_MS,
  );
  if (outcome === 'failed') {
    return false;
  }
  await shop.applySettlement(payment.id, outcome === 'settled', now());
  return true;
}

/**
 * Whether an order of a payment was replaced and its successor is not known
 * yet: only the history names it. `successor_wait_until` ends that wait.
 *
 * @param pending - The payment and its proofs.
 * @returns `true` while the history is asked for the successor.
 */
function missesSuccessor({ payment, proofs }: PendingPayment): boolean {
  return (
    payment.successorWaitUntil !== null &&
    proofs.some(
      ({ supersededByOrder }) =>
        supersededByOrder !== null &&
        !proofs.some((other) => other.providerOrder === supersededByOrder),
    )
  );
}

/**
 * Where Orchestra can tell something about a payment: each order that is
 * followed, the one whose next read is due first in front, then the history when
 * it has to name the successor of a replaced order; or the history alone of a
 * payment whose order is not known.
 *
 * @param shop - Service.
 * @param pending - The payment; its `next_history_at` is set while an order can come.
 * @param owesHistory - The history is asked for anyway: a read that failed
 *   after the order watch ended clears `next_history_at`, but brought no answer.
 * @returns Order ids or {@link HISTORY}; none when no order can come.
 */
function orderSources(
  shop: ShopPayments,
  { payment, proofs }: PendingPayment,
  owesHistory = false,
): string[] {
  if (shop.deps.orchestra === null) {
    return [];
  }
  const followed = proofs
    .filter(followsOrderStatus)
    .sort((a, b) => a.nextStatusAt!.getTime() - b.nextStatusAt!.getTime())
    .map((proof) => proof.providerOrder!);
  const asksHistory =
    missesSuccessor({ payment, proofs }) ||
    (followed.length === 0 && (owesHistory || payment.nextHistoryAt !== null));
  return asksHistory ? [...followed, HISTORY] : followed;
}

/**
 * Take a place and ask Orchestra.
 *
 * @param shop - Service.
 * @param reads - State of the service.
 * @param pending - The payment and its proofs.
 * @param source - One of its {@link orderSources}.
 * @returns The source, or `null` when it did not answer.
 */
async function readOrder(
  shop: ShopPayments,
  reads: StatusReads,
  { payment, proofs }: PendingPayment,
  source: string,
): Promise<string | null> {
  const nowMs = shop.deps.now();
  reads.places.push(nowMs);
  reads.orders.set(payment.id, nowMs);
  const proof = proofs.find((row) => row.providerOrder === source);
  const isRead =
    proof === undefined
      ? await readPaymentOrders(shop, payment.id, 'event')
      : await readOrderStatus(shop, proof, source, 'event');
  return isRead ? source : null;
}

/**
 * From when on a place for an order read is free.
 *
 * @param reads - State of the service.
 * @param nowMs - Clock.
 * @returns The instant in epoch milliseconds.
 */
function nextPlaceAt(reads: StatusReads, nowMs: number): number {
  reads.places = reads.places.filter((atMs) => atMs > nowMs - SHOP_HISTORY_INTERVAL_MS);
  return reads.places.length < SHOP_STATUS_ORDER_READS
    ? nowMs
    : reads.places[0]! + SHOP_HISTORY_INTERVAL_MS;
}

/**
 * Wait for an instant that can move meanwhile.
 *
 * @param now - Clock.
 * @param at - The instant, from the clock.
 * @returns Resolves once the instant has come.
 */
async function until(now: () => number, at: (nowMs: number) => number): Promise<void> {
  for (;;) {
    const nowMs = now();
    const leftMs = at(nowMs) - nowMs;
    if (leftMs <= 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, leftMs));
  }
}

/**
 * Ask Orchestra as soon as it is this payment's turn: after the rest of its
 * last order read, and behind the payments that came before. Nothing takes the
 * place of a read that waits, so each of them gets its turn. When every page
 * that compares the payment has left by then, it asks nothing and takes no
 * place, so the next one has its turn at once.
 *
 * @param shop - Service.
 * @param reads - State of the service.
 * @param paymentId - The payment.
 * @param source - What to ask.
 * @returns The source, `null` when it did not answer, or {@link NOTHING} when
 *   there is nothing to ask there any more or no page waits for it.
 */
async function queuedOrderRead(
  shop: ShopPayments,
  reads: StatusReads,
  paymentId: string,
  source: string,
): Promise<string | null> {
  const { now } = shop.deps;
  await until(now, () => (reads.orders.get(paymentId) ?? -Infinity) + SHOP_STATUS_REST_MS);
  reads.waiting += 1;
  const turn = reads.queue.then(async () => {
    try {
      await until(now, (nowMs) => nextPlaceAt(reads, nowMs));
      // The page that started this read keeps its entry until the read ended.
      if ([...reads.pages.get(paymentId)!].every((page) => page.aborted)) {
        return { read: NOTHING };
      }
      const pending = await pendingPayment(shop, paymentId);
      const isOpen =
        pending !== null && orderSources(shop, pending, source === HISTORY).includes(source);
      // The next one in the queue waits for the place, not for the answer.
      return { read: isOpen ? readOrder(shop, reads, pending, source) : NOTHING };
    } finally {
      reads.waiting -= 1;
    }
  });
  reads.queue = turn.then(
    () => undefined,
    () => undefined,
  );
  return (await turn).read;
}

/**
 * Read the sources of a payment that is still `Pending`. The order read runs
 * on by itself: an order moves a payment to `accepted`, which a wallet is told
 * as `Pending` too, so no answer to a wallet waits for it. It is left out while
 * no place is free or an open page waits for one.
 *
 * @param shop - Service.
 * @param reads - State of the service.
 * @param paymentId - The payment.
 * @param withOrder - `false` for an open page, which asks for the order itself.
 * @returns Resolves when the settlement was read; `false` when that failed.
 */
async function readSources(
  shop: ShopPayments,
  reads: StatusReads,
  paymentId: string,
  withOrder: boolean,
): Promise<boolean> {
  const { now } = shop.deps;
  const pending = await pendingPayment(shop, paymentId);
  if (pending === null) {
    return true;
  }
  const nowMs = now();
  forget(reads.orders, (atMs) => atMs, nowMs - SHOP_HISTORY_INTERVAL_MS);
  const [source] = orderSources(shop, pending);
  if (
    withOrder &&
    source !== undefined &&
    !reads.orders.has(paymentId) &&
    reads.waiting === 0 &&
    nextPlaceAt(reads, nowMs) <= nowMs
  ) {
    void shared(reads.orderRuns, paymentId, () =>
      logged(paymentId, readOrder(shop, reads, pending, source), null),
    );
  }
  let isAnswered = false;
  try {
    isAnswered = await readSettlement(shop, pending.payment);
  } finally {
    reads.settled.set(paymentId, { endedMs: now(), answeredFromMs: isAnswered ? nowMs : null });
  }
  return isAnswered;
}

/**
 * The settlement read of a payment that requests share.
 *
 * @param shop - Service.
 * @param reads - State of the service.
 * @param paymentId - The payment.
 * @param withOrder - Whether a read that starts now reads the order too.
 * @returns The read; `false` when it failed.
 */
function sharedSources(
  shop: ShopPayments,
  reads: StatusReads,
  paymentId: string,
  withOrder: boolean,
): Promise<boolean> {
  return shared(reads.running, paymentId, () =>
    logged(paymentId, readSources(shop, reads, paymentId, withOrder), false),
  );
}

/**
 * A status request met this payment: while it is `Pending`, read its settlement
 * at the LNURL server and its order at Orchestra, so that a lost event does not
 * hold the answer back. Requests that come meanwhile share the read, and one
 * within {@link SHOP_STATUS_REST_MS} after it gets its result. Orders are read
 * in the background, at most every {@link SHOP_HISTORY_INTERVAL_MS} per payment
 * and {@link SHOP_STATUS_ORDER_READS} times in that time over all.
 *
 * @param shop - Service.
 * @param paymentId - The payment.
 * @param waitMs - How long the request waits for the settlement read. The
 *   reads run on after it, and what they change raises the payment's signal.
 * @returns Resolves with the settlement read or after `waitMs`. A source that
 *   does not answer changes nothing, and a failing store is logged as
 *   `shop.status.read_failed`; the request then answers from the store.
 */
export async function compareShopPayment(
  shop: ShopPayments,
  paymentId: string,
  waitMs: number,
): Promise<void> {
  const reads = statusReadsOf(shop);
  forgetSettled(reads, shop.deps.now());
  if (reads.settled.has(paymentId) && !reads.running.has(paymentId)) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    sharedSources(shop, reads, paymentId, true),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Wait until a time has passed or nobody needs the result any more.
 *
 * @param ms - The time.
 * @param signal - Aborted when the result is no longer needed.
 * @returns Resolves then.
 */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, signal.aborted ? 0 : ms);
    signal.addEventListener('abort', done);
  });
}

/**
 * Repeat the api's own question to a source, after growing pauses, until the
 * source answers once. It carries no event: once answered, nothing is asked.
 *
 * @param signal - Aborted when nobody needs the answer any more.
 * @param read - Asks once; `false` when the source did not answer. It never rejects.
 * @returns Resolves with the first answer, or soon after the abort.
 */
export async function untilRead(signal: AbortSignal, read: () => Promise<boolean>): Promise<void> {
  let pauseMs = SHOP_STATUS_REST_MS;
  while (!signal.aborted && !(await read())) {
    await pause(pauseMs, signal);
    pauseMs = Math.min(2 * pauseMs, RETRY_MAX_PAUSE_MS);
  }
}

/**
 * A new connection of the payment page met this payment: read its settlement
 * and every order it has until each source has answered after the page asked.
 * Only a read that runs then or starts later counts, a source that fails is asked
 * again, and a read without a free place waits for its turn, so the page never
 * takes a state for compared that is not. When an order turns out to be replaced,
 * the history that names its successor is read too. What a read changes raises the
 * payment's signal.
 *
 * @param shop - Service.
 * @param paymentId - The payment.
 * @param signal - Aborted when the connection ended.
 * @returns Resolves once every source answered or the payment is final; also
 *   soon after the abort. Never rejects.
 */
export async function confirmShopPayment(
  shop: ShopPayments,
  paymentId: string,
  signal: AbortSignal,
): Promise<void> {
  const reads = statusReadsOf(shop);
  const pages = reads.pages.get(paymentId) ?? new Set<AbortSignal>();
  reads.pages.set(paymentId, pages.add(signal));
  const openedMs = shop.deps.now();
  forgetSettled(reads, openedMs);
  const settlement = async (): Promise<boolean> => {
    while (!reads.running.has(paymentId)) {
      const last = reads.settled.get(paymentId);
      if ((last?.answeredFromMs ?? -Infinity) > openedMs) {
        // Another page asked in the meantime, and its answer is as good.
        return true;
      }
      const restEndMs = (last?.endedMs ?? -Infinity) + SHOP_STATUS_REST_MS;
      const leftMs = restEndMs - shop.deps.now();
      if (leftMs <= 0 || signal.aborted) {
        break;
      }
      await pause(leftMs, signal);
    }
    return signal.aborted || sharedSources(shop, reads, paymentId, false);
  };
  const answered = new Set<string>();
  let wanted: string[] | null = null;
  const orders = async (): Promise<boolean> => {
    for (;;) {
      const pending = await pendingPayment(shop, paymentId);
      const owesHistory = wanted?.includes(HISTORY) === true;
      const sources = pending === null ? [] : orderSources(shop, pending, owesHistory);
      // An order that appears later came with an event or with one of these reads. Only the
      // successor of a replaced order is still unknown, and the history has to name it.
      wanted ??= sources;
      if (pending !== null && missesSuccessor(pending) && !wanted.includes(HISTORY)) {
        wanted = [...wanted, HISTORY];
      }
      const source = wanted.find((name) => sources.includes(name) && !answered.has(name));
      if (source === undefined || signal.aborted) {
        return true;
      }
      const read = await shared(reads.orderRuns, paymentId, () =>
        logged(paymentId, queuedOrderRead(shop, reads, paymentId, source), null),
      );
      if (read === null) {
        return false;
      }
      answered.add(read);
    }
  };
  await Promise.all([
    untilRead(signal, settlement),
    untilRead(signal, () => logged(paymentId, orders(), false)),
  ]);
  pages.delete(signal);
  if (pages.size === 0) {
    reads.pages.delete(paymentId);
  }
}
