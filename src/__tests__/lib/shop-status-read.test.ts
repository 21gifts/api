import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { SHOP_HISTORY_INTERVAL_MS } from '@/lib/shop-payment';
import {
  SHOP_STATUS_ORDER_PAYMENTS,
  SHOP_STATUS_REST_MS,
  compareShopPayment,
} from '@/lib/shop-status-read';
import {
  OFFER_USDT,
  OTHER_PAYMENT_ID,
  PAYMENT_HASH,
  PAYMENT_ID,
  T0,
  getPayment,
  getProof,
  harness,
  insertProofs,
  loggedEvents,
  paymentRow,
  proofRow,
  proofsOf,
  seed,
  txHash,
  uid,
  type Harness,
} from '@/__tests__/helpers/shop-proof-fixture';

const WAIT_MS = 4_000;
/** A payment whose settlement is read and whose issued details an order can follow. */
const WATCHED = {
  nextSettleAt: new Date(T0 + 5_000),
  nextHistoryAt: new Date(T0 + SHOP_HISTORY_INTERVAL_MS),
};
/** An order of the seeded USDT offer that no event told of. */
const ORDER = {
  id: 'o1',
  quoteId: 'q-usdt-pol',
  status: 'processing',
  sourceTxHash: txHash('a1'),
  recoveredFromOperationId: null,
  supersededByOperationId: null,
};

let warn: MockInstance;

beforeEach(() => {
  vi.useFakeTimers();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Names of the logged events. */
function events(): unknown[] {
  return loggedEvents(warn).map((row) => row['event']);
}

/** A harness with the seeded payment. */
async function seeded(payment: Parameters<typeof seed>[1] = WATCHED): Promise<Harness> {
  const h = harness();
  await seed(h, payment);
  return h;
}

/** A proof whose order is followed. */
function ordered(id: number, orderId: string, over: Parameters<typeof proofRow>[0] = {}) {
  return proofRow({
    id: uid(id),
    idempotencyKey: uid(id + 0x100),
    txHash: txHash(id.toString(16).slice(-2)),
    providerOrder: orderId,
    orderStatus: 'processing',
    orderFoundAt: new Date(T0),
    nextStatusAt: new Date(T0 + 10_000),
    ...over,
  });
}

describe('compareShopPayment', () => {
  it('pays a payment whose notice was lost, and one waits for nothing but the read', async () => {
    const h = await seeded();
    h.verify.set(PAYMENT_HASH, 'settled');
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    expect(await getPayment(h)).toMatchObject({ status: 'paid', paidBy: 'lightning' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares one read among the requests that come meanwhile, and rests after it', async () => {
    const h = await seeded();
    const ask = (): Promise<unknown> =>
      Promise.all(
        Array.from({ length: 10 }, () => compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS)),
      );
    await ask();
    expect(h.verifyReads.calls).toBe(1);
    h.clock.now += SHOP_STATUS_REST_MS - 1;
    await ask();
    expect(h.verifyReads.calls).toBe(1);
    h.clock.now += 1;
    await ask();
    expect(h.verifyReads.calls).toBe(2);
    // Another payment has its own read.
    await compareShopPayment(h.shop, OTHER_PAYMENT_ID, WAIT_MS);
    expect(h.verifyReads.calls).toBe(3);
  });

  it('waits no longer than it may; the read runs on and its result wakes a held request', async () => {
    const h = await seeded();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = h.shop.deps.fetchImpl;
    Object.assign(h.shop.deps, {
      fetchImpl: async (...args: Parameters<typeof inner>) => {
        await gate;
        return inner(...args);
      },
    });
    h.verify.set(PAYMENT_HASH, 'settled');
    let isOver = false;
    const asked = compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS).then(() => {
      isOver = true;
    });
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(isOver).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    expect(await getPayment(h)).toMatchObject({ status: 'open' });
    const changes = h.store.signal.subscribe(PAYMENT_ID);
    release();
    expect(await changes.wait(1_000)).toBe(true);
    changes.close();
    expect(await getPayment(h)).toMatchObject({ status: 'paid' });
  });

  it('leaves the payment as it is when a source does not answer, and logs a failing store', async () => {
    const h = await seeded();
    h.verify.set(PAYMENT_HASH, 'failed');
    h.orchestra.history.mockResolvedValue({ ok: false, reason: 'error' });
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    expect(h.verifyReads.calls).toBe(1);
    expect(await getPayment(h)).toMatchObject({ status: 'open', closedAt: null });
    expect(events()).not.toContain('shop.status.read_failed');

    h.clock.now += SHOP_STATUS_REST_MS;
    vi.spyOn(h.store, 'transaction').mockRejectedValueOnce(new Error('down'));
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ event: 'shop.status.read_failed', paymentId: PAYMENT_ID }),
    );
    // A failed read does not stop the next one.
    h.verify.set(PAYMENT_HASH, 'settled');
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    expect(await getPayment(h)).toMatchObject({ status: 'paid' });
  });

  it.each([
    ['paid', { status: 'paid', paidAt: new Date(T0) }],
    ['closed', { status: 'ended', endReason: 'window', closedAt: new Date(T0) }],
  ] as const)('asks nobody about a payment that is %s', async (_name, row) => {
    const h = await seeded({ ...WATCHED, ...row });
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    expect(h.verifyReads.calls).toBe(0);
    expect(h.orchestra.history).not.toHaveBeenCalled();
  });

  it('asks nobody about a payment that does not exist', async () => {
    const h = await seeded();
    await compareShopPayment(h.shop, uid(9), WAIT_MS);
    expect(h.verifyReads.calls).toBe(0);
  });

  it('finds the order of a deposit no event told of', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [ORDER], full: false });
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(await proofsOf(h)).toMatchObject([
      {
        source: 'detected',
        offerId: OFFER_USDT,
        txHash: ORDER.sourceTxHash,
        providerOrder: 'o1',
        orderStatus: 'processing',
      },
    ]);
    expect(events()).not.toContain('shop.defect.evm_transfer_missed');
  });

  it('applies the status of a known order that its stream did not bring, the next due first', async () => {
    const h = await seeded();
    await insertProofs(
      h,
      ordered(0x411, 'late', { nextStatusAt: new Date(T0 + 20_000) }),
      ordered(0x412, 'due'),
      ordered(0x413, 'done', { nextStatusAt: null }),
    );
    h.orchestra.status.mockResolvedValue({ ok: true, order: { ...ORDER, status: 'refunded' } });
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.orchestra.status.mock.calls.map(([orderId]) => orderId as unknown)).toEqual(['due']);
    expect(await getProof(h, uid(0x412))).toMatchObject({
      orderStatus: 'refunded',
      result: 'refunded',
    });
    expect(h.orchestra.history).not.toHaveBeenCalled();
  });

  it('waits for the order too when asked, also for one another request started, and no longer than it may', async () => {
    const h = await seeded();
    let answer: (value: unknown) => void = () => undefined;
    h.orchestra.history.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }) as never,
    );
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    let isOver = false;
    const asked = compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS, true).then(() => {
      isOver = true;
    });
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(isOver).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    const again = compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS, true);
    answer({ ok: true, orders: [ORDER], full: false });
    await again;
    expect(await proofsOf(h)).toMatchObject([{ providerOrder: 'o1' }]);
    expect(h.orchestra.history).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers while Orchestra is still silent', async () => {
    const h = await seeded();
    h.orchestra.history.mockReturnValue(new Promise(() => undefined));
    h.verify.set(PAYMENT_HASH, 'settled');
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    expect(await getPayment(h)).toMatchObject({ status: 'paid' });
  });

  it('keeps Orchestra for the watcher: pauses per payment and a limit over all', async () => {
    const h = await seeded();
    // A full page is read on, so every payment keeps its next history read.
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [], full: true });
    const ids = Array.from({ length: SHOP_STATUS_ORDER_PAYMENTS }, (_, i) => uid(0x21 + i));
    await h.store.transaction(async (tx) => {
      for (const [i, id] of ids.entries()) {
        await tx.insertPayment(
          paymentRow({
            ...WATCHED,
            id,
            accountId: uid(0xb1 + i),
            paymentHash: `c${i}`.repeat(32),
            bolt11: `lnbc${i}`,
          }),
        );
      }
    });
    const askAll = async (): Promise<void> => {
      for (const id of [PAYMENT_ID, ...ids]) {
        await compareShopPayment(h.shop, id, WAIT_MS);
      }
      await vi.advanceTimersByTimeAsync(0);
    };
    await askAll();
    expect(h.orchestra.history).toHaveBeenCalledTimes(SHOP_STATUS_ORDER_PAYMENTS);
    h.clock.now += SHOP_HISTORY_INTERVAL_MS - 1;
    await askAll();
    expect(h.orchestra.history).toHaveBeenCalledTimes(SHOP_STATUS_ORDER_PAYMENTS);
    // The settlement is read for each of them all the same.
    expect(h.verifyReads.calls).toBe(2 * (ids.length + 1));
    h.clock.now += 1 + SHOP_STATUS_REST_MS;
    await askAll();
    expect(h.orchestra.history).toHaveBeenCalledTimes(2 * SHOP_STATUS_ORDER_PAYMENTS);
  });

  it('reads no order without issued details or without Orchestra', async () => {
    const none = await seeded({ nextSettleAt: WATCHED.nextSettleAt });
    await compareShopPayment(none.shop, PAYMENT_ID, WAIT_MS);
    expect(none.orchestra.history).not.toHaveBeenCalled();
    const h = harness({ orchestra: false });
    await seed(h, WATCHED);
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    expect(h.verifyReads.calls).toBe(1);
    expect(events()).toEqual([]);
  });
});
