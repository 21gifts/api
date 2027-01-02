/**
 * Event path of the payment page: one open connection of server-sent events
 * that tells the state of one shop payment, and each change of it, as
 * `docs/shop-stablecoin-payment.md`, Payment events, describes.
 */

import { FOND_EVENTS_KEEPALIVE_MS } from '@/lib/fond-payment-feed';
import { errorLogFields, logEvent } from '@/lib/log';
import { dfxPaymentStatus } from '@/lib/shop-payment';
import type { ShopPayment, ShopPaymentStore } from '@/lib/shop-payment-store';

/** Payment event connections one process serves at the same time. */
export const SHOP_EVENTS_MAX_CONNECTIONS = 1_000;

/** How many of them one client address holds; a page needs one, and the pages of a shared network count together. */
export const SHOP_EVENTS_MAX_CONNECTIONS_PER_CLIENT = 50;

/** What a page follows: the payment of a till charge, or a payment by its id. */
export type ShopEventSubject = { kind: 'charge' | 'payment'; id: string };

/** What {@link shopPaymentEventStream} reads. */
export interface ShopPaymentEventDeps {
  /** Shop payment rows and their signal. */
  store: Pick<ShopPaymentStore, 'transaction' | 'signal'>;
  /**
   * Compares a payment with its sources. It resolves only once every source
   * answered, or after the signal, which says that the page left. It never
   * rejects.
   */
  compare: (paymentId: string, left: AbortSignal) => Promise<void>;
  /** Clock in epoch milliseconds. */
  now: () => number;
}

/**
 * The event that names a payment: its identity, its sats, and its state in one
 * message, and whether that state is still being compared with its sources.
 */
function paymentEvent(payment: ShopPayment, comparing: boolean): string {
  const status = dfxPaymentStatus(payment);
  const data = {
    payment: payment.id,
    charge: payment.posChargeId,
    amountSats: payment.amountSats,
    status,
    paymentStatus: payment.status,
    // Paid and closed are final; nothing a source says changes them.
    comparing: comparing && status === 'Pending',
  };
  return `event: payment\ndata: ${JSON.stringify(data)}\n\n`;
}

/** The event that says that there is no such payment and that none will follow. */
const GONE_EVENT = 'event: gone\ndata: {}\n\n';

/**
 * The body of one `GET /lnurlp/events/:username` answer.
 *
 * It sends the state on hand when the connection opens and, while the payment
 * is pending, starts a comparison with its sources at the same time. The state
 * is marked `comparing` until every source answered, and then sent once more,
 * so a lost notice does not leave a page that is loaded again with an old
 * state, and a source that failed does not make it look compared. After that
 * every other state follows as soon as its commit raises the signal. Nothing
 * is read between two signals. A pending charge without a
 * payment sends nothing until its payment opens, which is an event itself and
 * needs no comparison, or until the charge runs out at the instant its row
 * names, which no commit tells: then the page hears that it is gone. A failed
 * read ends the connection, and the browser opens a new one.
 *
 * @param deps - Store, comparison, and clock.
 * @param accountId - Account of the shop.
 * @param subject - The charge or the payment to follow.
 * @param onEnd - Called once when the connection ends.
 * @returns The body; cancelling it ends the subscription.
 */
export function shopPaymentEventStream(
  deps: ShopPaymentEventDeps,
  accountId: string,
  subject: ShopEventSubject,
  onEnd: () => void,
): ReadableStream<Uint8Array> {
  const { store, compare, now } = deps;
  const encoder = new TextEncoder();
  // A charge without a payment hears of its payment by the account's id. Once the payment is known
  // its own id counts, which an account merge never changes.
  let key = subject.kind === 'payment' ? subject.id : accountId;
  let changes = store.signal.subscribe(key);
  let ended = false;
  const left = new AbortController();
  let changed = true;
  let told = '';
  let isFirst = true;
  /** The comparison with the sources while it runs. */
  let comparison: Promise<void> | null = null;
  /** The wait for the signal while it runs. */
  let signalled: Promise<void> | null = null;
  /** When the pending charge runs out while it has no payment. */
  let chargeEndsMs = Infinity;

  const end = (): void => {
    if (!ended) {
      ended = true;
      left.abort();
      changes.close();
      onEnd();
    }
  };

  /** The event of the state on hand, or `''` while a pending charge has no payment. */
  const read = async (): Promise<string> => {
    chargeEndsMs = Infinity;
    const found = await store.transaction(async (tx) => {
      if (subject.kind === 'payment') {
        return (await tx.getPayment(subject.id)) ?? 'gone';
      }
      const payment = await tx.paymentForCharge(subject.id);
      if (payment !== null) {
        return payment;
      }
      const pending = await tx.pendingCharge(accountId, now());
      if (pending?.id !== subject.id) {
        return 'gone';
      }
      chargeEndsMs = pending.expiresAt.getTime();
      return 'opening';
    });
    const isOnHand = isFirst;
    isFirst = false;
    if (found === 'gone') {
      return GONE_EVENT;
    }
    if (found === 'opening') {
      return '';
    }
    if (!ended && key !== found.id) {
      key = found.id;
      changes.close();
      changes = store.signal.subscribe(key);
      // A change between the read and this subscription is read again.
      changed = true;
    }
    if (isOnHand && !ended && dfxPaymentStatus(found) === 'Pending') {
      comparison = compare(found.id, left.signal).then(() => {
        comparison = null;
        changed = true;
      });
    }
    return paymentEvent(found, comparison !== null);
  };

  /** Waits for the next change, the end of the comparison or the charge, or the next comment line. */
  const wait = async (): Promise<void> => {
    const waitMs = Math.min(FOND_EVENTS_KEEPALIVE_MS, chargeEndsMs - now());
    // A subscription carries one wait at a time, so one the comparison overtook is waited on further.
    signalled ??= changes.wait(waitMs).then((raised) => {
      signalled = null;
      changed ||= raised || now() >= chargeEndsMs;
    });
    await (comparison === null ? signalled : Promise.race([signalled, comparison]));
  };

  /** The next text to send; the end of the connection ends the wait for it too. */
  const next = async (): Promise<string> => {
    for (;;) {
      if (changed) {
        changed = false;
        const text = await read();
        if (text !== told) {
          told = text;
          return text;
        }
      } else {
        await wait();
        if (!changed) {
          return ':\n\n';
        }
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('retry: 1000\n\n'));
    },
    async pull(controller) {
      try {
        const text = await next();
        if (!ended) {
          controller.enqueue(encoder.encode(text));
        }
      } catch (error) {
        logEvent('shop.events.failed', errorLogFields(error));
        end();
        controller.error(error);
      }
    },
    cancel: end,
  });
}
