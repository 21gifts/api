/**
 * What a status request of OpenCryptoPay v2 asks the sources themselves
 * (`docs/shop-stablecoin-payment.md`, v2 status). The LNURL server's notice
 * and Orchestra's event stream are the events of a payment, and each can be
 * lost; the request that waits for the result is then the next event, so it
 * does not answer from the store alone.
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

/** Pause after a settlement read of a payment; a request in it gets the result of that read. */
export const SHOP_STATUS_REST_MS = 2_000;
/**
 * Payments whose orders requests may have read within
 * {@link SHOP_HISTORY_INTERVAL_MS}: at most 12 of the 50 Orchestra reads per
 * minute. The watcher's duties take up to 30, and the rest is for the events.
 */
export const SHOP_STATUS_ORDER_PAYMENTS = 2;

/** What this process keeps per service about the reads of status requests. */
interface StatusReads {
  /** The settlement read of a payment that requests share. */
  running: Map<string, Promise<void>>;
  /** When the last settlement read of a payment ended, by payment. */
  settled: Map<string, number>;
  /** When the last order read of a payment began, by payment. */
  orders: Map<string, number>;
  /** The order read of a payment that runs. */
  orderRuns: Map<string, Promise<void>>;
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
    reads = { running: new Map(), settled: new Map(), orders: new Map(), orderRuns: new Map() };
    statusReads.set(shop, reads);
  }
  return reads;
}

/**
 * Forget every read that is older than its pause.
 *
 * @param times - Read times by payment.
 * @param beforeMs - The pause of a read before this instant is over.
 */
function forget(times: Map<string, number>, beforeMs: number): void {
  for (const [paymentId, atMs] of times) {
    if (atMs <= beforeMs) {
      times.delete(paymentId);
    }
  }
}

/**
 * A failed read is logged; the request then answers from the store.
 *
 * @param paymentId - The payment.
 * @param read - The read.
 * @returns Resolves when the read ended, also when it failed.
 */
async function logged(paymentId: string, read: Promise<unknown>): Promise<void> {
  try {
    await read;
  } catch (error) {
    logEvent('shop.status.read_failed', { paymentId, ...errorLogFields(error) });
  }
}

/**
 * Ask the LNURL server whether the payment's BOLT11 settled, and apply it as
 * the settlement duty does. The duty's own schedule stays as it is. When the
 * notice does not follow either, `shop.defect.notice_missed` is logged.
 *
 * @param shop - Service.
 * @param payment - The payment.
 */
async function readSettlement(shop: ShopPayments, payment: ShopPayment): Promise<void> {
  const { lnurlServer, fetchImpl, now } = shop.deps;
  const outcome = await verifyLightningPayment(
    lnurlServer,
    fetchImpl,
    payment.paymentHash,
    SHOP_WORKER_CALL_TIMEOUT_MS,
  );
  if (outcome !== 'failed') {
    await shop.applySettlement(payment.id, outcome === 'settled', now());
  }
}

/**
 * Ask Orchestra about the payment's order: the status of the one that is
 * followed (of several the one whose next read is due first, so they take
 * turns), or the history of a payment whose order is not known.
 *
 * @param shop - Service.
 * @param payment - The payment; its `next_history_at` is set while an order can come.
 * @param proofs - Its proofs.
 */
async function readOrder(
  shop: ShopPayments,
  payment: ShopPayment,
  proofs: readonly ShopProof[],
): Promise<void> {
  const [proof] = proofs
    .filter(followsOrderStatus)
    .sort((a, b) => a.nextStatusAt!.getTime() - b.nextStatusAt!.getTime());
  if (proof !== undefined) {
    await readOrderStatus(shop, proof, proof.providerOrder!, 'event');
  } else if (payment.nextHistoryAt !== null) {
    await readPaymentOrders(shop, payment.id, 'event');
  }
}

/**
 * Read the sources of a payment that is still `Pending`. The order read runs
 * on by itself: an order moves a payment to `accepted`, which a wallet is told
 * as `Pending` too, so no answer to a wallet waits for it. The payment page
 * shows `accepted`, so its connection does.
 *
 * @param shop - Service.
 * @param reads - State of the service.
 * @param paymentId - The payment.
 * @returns Resolves when the settlement was read.
 */
async function readSources(
  shop: ShopPayments,
  reads: StatusReads,
  paymentId: string,
): Promise<void> {
  const { now, orchestra } = shop.deps;
  const { payment, proofs } = await shop.store.transaction(async (tx) => ({
    payment: await tx.getPayment(paymentId),
    proofs: await tx.proofsOf(paymentId),
  }));
  if (payment === null || dfxPaymentStatus(payment) !== 'Pending') {
    return;
  }
  const nowMs = now();
  forget(reads.orders, nowMs - SHOP_HISTORY_INTERVAL_MS);
  if (
    orchestra !== null &&
    !reads.orders.has(paymentId) &&
    reads.orders.size < SHOP_STATUS_ORDER_PAYMENTS
  ) {
    reads.orders.set(paymentId, nowMs);
    const order = logged(paymentId, readOrder(shop, payment, proofs)).finally(() =>
      reads.orderRuns.delete(paymentId),
    );
    reads.orderRuns.set(paymentId, order);
  }
  try {
    await readSettlement(shop, payment);
  } finally {
    reads.settled.set(paymentId, now());
  }
}

/**
 * A status request or a new connection of the payment page met this payment:
 * while it is `Pending`, read its settlement at the LNURL server and its order
 * at Orchestra, so that a lost event does not hold the answer back. Requests that come meanwhile share the
 * read, and one within {@link SHOP_STATUS_REST_MS} after it gets its result.
 * Orders are read at most every {@link SHOP_HISTORY_INTERVAL_MS} per payment
 * and for {@link SHOP_STATUS_ORDER_PAYMENTS} payments in that time.
 *
 * @param shop - Service.
 * @param paymentId - The payment.
 * @param waitMs - How long the request waits for the settlement read. The
 *   reads run on after it, and what they change raises the payment's signal.
 * @param withOrder - Whether the request waits within `waitMs` for a running
 *   order read too.
 * @returns Resolves with the settlement read or after `waitMs`. A source that
 *   does not answer changes nothing, and a failing store is logged as
 *   `shop.status.read_failed`; the request then answers from the store.
 */
export async function compareShopPayment(
  shop: ShopPayments,
  paymentId: string,
  waitMs: number,
  withOrder = false,
): Promise<void> {
  const reads = statusReadsOf(shop);
  forget(reads.settled, shop.deps.now() - SHOP_STATUS_REST_MS);
  let read = reads.running.get(paymentId);
  if (read === undefined && !reads.settled.has(paymentId)) {
    read = logged(paymentId, readSources(shop, reads, paymentId)).finally(() =>
      reads.running.delete(paymentId),
    );
    reads.running.set(paymentId, read);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    withOrder ? Promise.resolve(read).then(() => reads.orderRuns.get(paymentId)) : read,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
}
