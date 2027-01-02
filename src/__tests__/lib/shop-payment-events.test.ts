import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { FOND_EVENTS_KEEPALIVE_MS } from '@/lib/fond-payment-feed';
import type { PosCharge } from '@/lib/pos-charge';
import { shopPaymentEventStream, type ShopEventSubject } from '@/lib/shop-payment-events';
import {
  ACCOUNT_ID,
  PAYMENT_ID,
  T0,
  harness,
  loggedEvents,
  paymentRow,
  uid,
  type Harness,
} from '@/__tests__/helpers/shop-proof-fixture';

const CHARGE_ID = uid(0x301);
const RETRY = 'retry: 1000\n\n';
const GONE = 'event: gone\ndata: {}\n\n';

let warn: MockInstance;

beforeEach(() => {
  vi.useFakeTimers();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The till's pending charge. */
function charge(): PosCharge {
  return {
    id: CHARGE_ID,
    accountId: ACCOUNT_ID,
    amountSats: 21,
    status: 'pending',
    createdAt: new Date(T0),
    expiresAt: new Date(T0 + 300_000),
    paidAt: null,
    sparkInvoice: null,
    amountCurrency: null,
    amountText: null,
    fiatUsd: null,
    fiatChf: null,
    fiatEur: null,
    fiatPhp: null,
  };
}

/** One open connection: `next` reads its next text. Nothing differs at the sources by default. */
function open(
  h: Harness,
  subject: ShopEventSubject,
  compare: (paymentId: string, left: AbortSignal) => Promise<void> = () => Promise.resolve(),
) {
  const onEnd = vi.fn();
  const reader = shopPaymentEventStream(
    { store: h.store, compare, now: () => h.clock.now },
    ACCOUNT_ID,
    subject,
    onEnd,
  ).getReader();
  const decoder = new TextDecoder();
  return {
    onEnd,
    reader,
    next: async (): Promise<string> => decoder.decode((await reader.read()).value),
  };
}

/** The `payment` event of the fixture's payment. */
function payment(
  status: string,
  paymentStatus: string,
  of: string | null = null,
  comparing = false,
): string {
  const data = {
    payment: PAYMENT_ID,
    charge: of,
    amountSats: paymentRow().amountSats,
    status,
    paymentStatus,
    comparing,
  };
  return `event: payment\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Commits a change of the payment, as the api's own writers do. */
async function patch(h: Harness, change: object): Promise<void> {
  await h.store.transaction((tx) => tx.updatePayment(PAYMENT_ID, {}, change));
}

const ACCEPTED = { status: 'accepted', acceptedAt: new Date(T0) };
const PAID = { status: 'paid', paidAt: new Date(T0), paidBy: 'lightning' };

describe('shopPaymentEventStream', () => {
  it('tells the state on hand on opening, and every change as soon as it is stored', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow()));
    const { next, reader, onEnd } = open(h, { kind: 'payment', id: PAYMENT_ID });
    expect(await next()).toBe(RETRY);
    expect(await next()).toBe(payment('Pending', 'open', null, true));
    expect(await next()).toBe(payment('Pending', 'open'));
    const accepted = next();
    await patch(h, ACCEPTED);
    expect(await accepted).toBe(payment('Pending', 'accepted'));
    const paid = next();
    await patch(h, PAID);
    expect(await paid).toBe(payment('Completed', 'paid'));
    await reader.cancel();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(h.store.signal.size).toBe(0);
  });

  it('tells an accepted payment of a till charge to a page that loads only then, and its settlement', async () => {
    const h = harness();
    await h.store.transaction(async (tx) => {
      await tx.insertCharge(charge());
      await tx.insertPayment(paymentRow({ posChargeId: CHARGE_ID, ...ACCEPTED } as never));
    });
    const { next } = open(h, { kind: 'charge', id: CHARGE_ID });
    await next();
    expect(await next()).toBe(payment('Pending', 'accepted', CHARGE_ID, true));
    expect(await next()).toBe(payment('Pending', 'accepted', CHARGE_ID));
    const paid = next();
    await patch(h, PAID);
    expect(await paid).toBe(payment('Completed', 'paid', CHARGE_ID));
  });

  it('says nothing while the payment of a pending charge opens, and then names it', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertCharge(charge()));
    const compare = vi.fn(() => Promise.resolve());
    const { next } = open(h, { kind: 'charge', id: CHARGE_ID }, compare);
    await next();
    const opened = next();
    await vi.advanceTimersByTimeAsync(FOND_EVENTS_KEEPALIVE_MS);
    expect(await opened).toBe(':\n\n');
    const named = next();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow({ posChargeId: CHARGE_ID })));
    // Its opening is the event, so there is nothing to compare.
    expect(await named).toBe(payment('Pending', 'open', CHARGE_ID));
    expect(compare).not.toHaveBeenCalled();
  });

  it('says that a charge without a payment is gone at the instant it runs out', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertCharge(charge()));
    const { next } = open(h, { kind: 'charge', id: CHARGE_ID });
    await next();
    h.clock.now = T0 + 300_000 - 2_000;
    const gone = next();
    await vi.advanceTimersByTimeAsync(0);
    const reads = vi.spyOn(h.store, 'transaction');
    h.clock.now += 1_999;
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reads).not.toHaveBeenCalled();
    h.clock.now += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(await gone).toBe(GONE);
    expect(reads).toHaveBeenCalledTimes(1);
    // It is over: only comment lines follow.
    const idle = next();
    await vi.advanceTimersByTimeAsync(FOND_EVENTS_KEEPALIVE_MS);
    expect(await idle).toBe(':\n\n');
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('compares a pending payment with its sources on every new connection, beside the first event', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow()));
    let finish = (): void => undefined;
    const signals: AbortSignal[] = [];
    const compare = vi.fn((_paymentId: string, left: AbortSignal) => {
      signals.push(left);
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    for (let connection = 1; connection <= 2; connection += 1) {
      const { next, reader } = open(h, { kind: 'payment', id: PAYMENT_ID }, compare);
      await next();
      expect(await next()).toBe(payment('Pending', 'open', null, true));
      expect(compare).toHaveBeenCalledTimes(connection);
      expect(compare).toHaveBeenLastCalledWith(PAYMENT_ID, expect.any(AbortSignal));
      const compared = next();
      await vi.advanceTimersByTimeAsync(1_000);
      finish();
      expect(await compared).toBe(payment('Pending', 'open'));
      expect(signals.at(-1)?.aborted).toBe(false);
      await reader.cancel();
      expect(signals.at(-1)?.aborted).toBe(true);
    }
  });

  it('tells a settlement the comparison found, whose notice was lost, and then only waits', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow()));
    const { next } = open(h, { kind: 'payment', id: PAYMENT_ID }, () => patch(h, PAID));
    await next();
    expect(await next()).toBe(payment('Pending', 'open', null, true));
    expect(await next()).toBe(payment('Completed', 'paid'));
    const idle = next();
    await vi.advanceTimersByTimeAsync(FOND_EVENTS_KEEPALIVE_MS);
    expect(await idle).toBe(':\n\n');
  });

  it('tells a change that comes during and after a comparison, which runs on beside comment lines', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow()));
    let finish = (): void => undefined;
    const { next } = open(
      h,
      { kind: 'payment', id: PAYMENT_ID },
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await next();
    await next();
    const idle = next();
    await vi.advanceTimersByTimeAsync(FOND_EVENTS_KEEPALIVE_MS);
    expect(await idle).toBe(':\n\n');
    const accepted = next();
    await patch(h, ACCEPTED);
    expect(await accepted).toBe(payment('Pending', 'accepted', null, true));
    const compared = next();
    await vi.advanceTimersByTimeAsync(0);
    finish();
    expect(await compared).toBe(payment('Pending', 'accepted'));
    // The wait the comparison overtook still hears the signal.
    const paid = next();
    await vi.advanceTimersByTimeAsync(0);
    await patch(h, PAID);
    expect(await paid).toBe(payment('Completed', 'paid'));
  });

  it('asks no source about a payment that is paid', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow(PAID as never)));
    const compare = vi.fn(() => Promise.resolve());
    const { next } = open(h, { kind: 'payment', id: PAYMENT_ID }, compare);
    await next();
    expect(await next()).toBe(payment('Completed', 'paid'));
    expect(compare).not.toHaveBeenCalled();
  });

  it('keeps hearing of the payment after its account changed', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow({ posChargeId: CHARGE_ID })));
    const { next } = open(h, { kind: 'charge', id: CHARGE_ID });
    await next();
    await next();
    await next();
    const paid = next();
    await vi.advanceTimersByTimeAsync(0);
    // Only the payment's own id is raised.
    const unheard = h.store.signal.subscribe(ACCOUNT_ID);
    h.store.signal.raise([PAYMENT_ID]);
    await patch(h, PAID);
    expect(await paid).toBe(payment('Completed', 'paid', CHARGE_ID));
    unheard.close();
  });

  it.each<[string, ShopEventSubject]>([
    ['a payment the api does not know', { kind: 'payment', id: PAYMENT_ID }],
    ['a charge that is not pending and has no payment', { kind: 'charge', id: CHARGE_ID }],
  ])('says that %s is gone', async (_name, subject) => {
    const { next } = open(harness(), subject);
    await next();
    expect(await next()).toBe(GONE);
  });

  it('reads nothing and only keeps the connection open while nothing changes', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow()));
    const { next } = open(h, { kind: 'payment', id: PAYMENT_ID });
    await next();
    await next();
    await next();
    const reads = vi.spyOn(h.store, 'transaction');
    for (let pause = 0; pause < 3; pause += 1) {
      const text = next();
      await vi.advanceTimersByTimeAsync(FOND_EVENTS_KEEPALIVE_MS);
      expect(await text).toBe(':\n\n');
    }
    expect(reads).not.toHaveBeenCalled();
    // A raised signal without another state is read and says nothing.
    const text = next();
    h.store.signal.raiseAll();
    await vi.advanceTimersByTimeAsync(FOND_EVENTS_KEEPALIVE_MS);
    expect(await text).toBe(':\n\n');
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('ends the connection when the store fails, so that the browser opens a new one', async () => {
    const h = harness();
    vi.spyOn(h.store, 'transaction').mockRejectedValue(new Error('down'));
    const { next, onEnd } = open(h, { kind: 'payment', id: PAYMENT_ID });
    await next();
    await expect(next()).rejects.toThrow('down');
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(h.store.signal.size).toBe(0);
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ event: 'shop.events.failed', name: 'Error' }),
    );
  });

  it('writes and follows nothing more when the page leaves during a read or a wait', async () => {
    const h = harness();
    await h.store.transaction((tx) => tx.insertPayment(paymentRow({ posChargeId: CHARGE_ID })));
    const reading = open(h, { kind: 'charge', id: CHARGE_ID });
    await reading.next();
    await reading.reader.cancel();
    await vi.advanceTimersByTimeAsync(0);
    const waiting = open(h, { kind: 'charge', id: CHARGE_ID });
    await waiting.next();
    await waiting.next();
    await vi.advanceTimersByTimeAsync(0);
    await waiting.reader.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.signal.size).toBe(0);
    expect(reading.onEnd).toHaveBeenCalledTimes(1);
    expect(waiting.onEnd).toHaveBeenCalledTimes(1);
  });
});
