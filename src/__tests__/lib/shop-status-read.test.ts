import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { SHOP_HISTORY_INTERVAL_MS } from '@/lib/shop-payment';
import {
  SHOP_STATUS_ORDER_READS,
  SHOP_STATUS_REST_MS,
  compareShopPayment,
  confirmShopPayment,
  untilRead,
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

/** More pending payments beside the seeded one; by default an order can come for each. */
async function others(
  h: Harness,
  count: number,
  over: Parameters<typeof paymentRow>[0] = WATCHED,
): Promise<string[]> {
  const ids = Array.from({ length: count }, (_, i) => uid(0x21 + i));
  await h.store.transaction(async (tx) => {
    for (const [i, id] of ids.entries()) {
      await tx.insertPayment(
        paymentRow({
          ...over,
          id,
          accountId: uid(0xb1 + i),
          paymentHash: `c${i}`.repeat(32),
          bolt11: `lnbc${i}`,
        }),
      );
    }
  });
  return ids;
}

/** Let time pass for the timers and the clock of the service, second by second. */
async function pass(h: Harness, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    h.clock.now += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
  }
}

/** An open page that compares a payment. */
function page(h: Harness, id: string = PAYMENT_ID): { isOver: () => boolean; leave: () => void } {
  const left = new AbortController();
  let over = false;
  void confirmShopPayment(h.shop, id, left.signal).then(() => {
    over = true;
  });
  return { isOver: () => over, leave: () => left.abort() };
}

describe('untilRead', () => {
  it('asks no more when the page left while the source failed', async () => {
    const left = new AbortController();
    const read = vi.fn(async () => {
      left.abort();
      return false;
    });
    let over = false;
    void untilRead(left.signal, read).then(() => {
      over = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('confirmShopPayment', () => {
  const EMPTY = { ok: true, orders: [], full: false } as const;

  it('is over once the settlement and the order were read', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [ORDER], full: false });
    const { isOver } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(isOver()).toBe(true);
    expect(await proofsOf(h)).toMatchObject([{ providerOrder: 'o1' }]);
    expect(h.verifyReads.calls).toBe(1);
    // The history brought the order with its status: it is not asked for again.
    expect(h.orchestra.status).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for its turn while others took both places, and reads the order then', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [], full: true });
    for (const id of await others(h, SHOP_STATUS_ORDER_READS)) {
      await compareShopPayment(h.shop, id, WAIT_MS);
    }
    h.orchestra.history.mockClear();
    const { isOver } = page(h);
    await pass(h, SHOP_HISTORY_INTERVAL_MS - 1_000);
    expect(h.verifyReads.calls).toBe(SHOP_STATUS_ORDER_READS + 1);
    expect(h.orchestra.history).not.toHaveBeenCalled();
    expect(isOver()).toBe(false);
    await pass(h, 1_000);
    expect(h.orchestra.history).toHaveBeenCalledTimes(1);
    expect(isOver()).toBe(true);
  });

  it('is not held up by payments without details, which take no place', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue(EMPTY);
    for (const id of await others(h, 3, { nextSettleAt: WATCHED.nextSettleAt })) {
      expect(page(h, id).isOver()).toBe(false);
      await compareShopPayment(h.shop, id, WAIT_MS);
    }
    const { isOver } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.orchestra.history).toHaveBeenCalledTimes(1);
    expect(isOver()).toBe(true);
  });

  it('gives every waiting page its turn, before any status request', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [], full: true });
    const ids = [PAYMENT_ID, ...(await others(h, 4))];
    const pages = ids.slice(0, 4).map((id) => page(h, id));
    await vi.advanceTimersByTimeAsync(0);
    expect(pages.map(({ isOver }) => isOver())).toEqual([true, true, false, false]);
    for (let second = 0; second < SHOP_HISTORY_INTERVAL_MS; second += 1_000) {
      await compareShopPayment(h.shop, ids[4]!, WAIT_MS);
      await pass(h, 1_000);
    }
    expect(pages.every(({ isOver }) => isOver())).toBe(true);
    const asked = h.orchestra.history.mock.calls.map(([bolt11]) => bolt11 as unknown);
    expect(asked).toEqual(['lnbc21u1test', 'lnbc0', 'lnbc1', 'lnbc2']);
  });

  it('asks a source that failed again, after growing pauses, until it answers', async () => {
    const h = await seeded();
    h.verify.set(PAYMENT_HASH, 'failed');
    h.orchestra.history.mockResolvedValue({ ok: false, reason: 'error' });
    const { isOver } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    expect([h.verifyReads.calls, h.orchestra.history.mock.calls.length]).toEqual([1, 1]);
    await pass(h, 2_000);
    expect(h.verifyReads.calls).toBe(2);
    await pass(h, 4_000);
    expect(h.verifyReads.calls).toBe(3);
    h.verify.set(PAYMENT_HASH, 'open');
    await pass(h, 30_000);
    expect(h.verifyReads.calls).toBe(4);
    expect(isOver()).toBe(false);
    h.orchestra.history.mockRejectedValueOnce(new Error('down'));
    h.orchestra.history.mockResolvedValue(EMPTY);
    await pass(h, 30_000);
    expect(isOver()).toBe(true);
    expect(events()).toContain('shop.status.read_failed');
    const calls = h.orchestra.history.mock.calls.length;
    await pass(h, 60_000);
    expect([h.verifyReads.calls, h.orchestra.history.mock.calls.length]).toEqual([4, calls]);
  });

  it('logs a failing store and asks again', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue(EMPTY);
    vi.spyOn(h.store, 'transaction').mockRejectedValueOnce(new Error('down'));
    const { isOver } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(isOver()).toBe(false);
    expect(events()).toContain('shop.status.read_failed');
    await pass(h, 4_000);
    expect(isOver()).toBe(true);
  });

  it('takes no result from before it opened, but one that is under way', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [], full: true });
    await compareShopPayment(h.shop, PAYMENT_ID, WAIT_MS);
    await vi.advanceTimersByTimeAsync(0);
    h.verify.set(PAYMENT_HASH, 'settled');
    const first = page(h);
    const second = page(h);
    await pass(h, SHOP_STATUS_REST_MS - 1_000);
    expect(first.isOver()).toBe(false);
    expect(h.verifyReads.calls).toBe(1);
    await pass(h, 1_000);
    expect(first.isOver() && second.isOver()).toBe(true);
    expect(h.verifyReads.calls).toBe(2);
    expect(await getPayment(h)).toMatchObject({ status: 'paid' });
  });

  it('asks for every order that is followed, each once', async () => {
    const h = await seeded();
    await insertProofs(
      h,
      ordered(0x411, 'late', { nextStatusAt: new Date(T0 + 3_600_000) }),
      ordered(0x412, 'due'),
    );
    h.orchestra.status.mockImplementation((async (id: string) => ({
      ok: true,
      order: { ...ORDER, id, status: 'processing' },
    })) as never);
    const { isOver } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(isOver()).toBe(false);
    await pass(h, SHOP_STATUS_REST_MS);
    expect(isOver()).toBe(true);
    expect(h.orchestra.status.mock.calls.map(([id]) => id as unknown)).toEqual(['due', 'late']);
  });

  it('asks the history for the successor of an order that was replaced', async () => {
    const h = await seeded();
    await insertProofs(h, ordered(0x411, 'o1'));
    h.orchestra.status.mockImplementation((async (id: string) => ({
      ok: true,
      order: { ...ORDER, id, status: 'unfulfilled', supersededByOperationId: 'o2' },
    })) as never);
    h.orchestra.history.mockResolvedValueOnce({ ok: false, reason: 'error' });
    h.orchestra.history.mockResolvedValue({
      ok: true,
      orders: [{ ...ORDER, id: 'o2', sourceTxHash: txHash('a2') }],
      full: false,
    });
    const { isOver } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.orchestra.status).toHaveBeenCalledTimes(1);
    expect(isOver()).toBe(false);
    await pass(h, SHOP_STATUS_REST_MS);
    expect(h.orchestra.history).toHaveBeenCalledTimes(1);
    // The source that names the successor did not answer: nothing is compared yet.
    expect(isOver()).toBe(false);
    await pass(h, SHOP_HISTORY_INTERVAL_MS);
    expect(h.orchestra.history).toHaveBeenCalledTimes(2);
    expect(isOver()).toBe(true);
    expect((await proofsOf(h)).map((proof) => proof.providerOrder).sort()).toEqual(['o1', 'o2']);
    // The successor came with its status, and the replaced order is asked for once.
    expect(h.orchestra.status).toHaveBeenCalledTimes(1);
    // A page that opens later has no history to wait for.
    page(h);
    await pass(h, SHOP_HISTORY_INTERVAL_MS);
    expect(h.orchestra.history).toHaveBeenCalledTimes(2);
  });

  it('gives the turn of a page that left to the next one, but not that of a page that stays', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [], full: true });
    const ids = await others(h, SHOP_STATUS_ORDER_READS + 2);
    for (const id of ids.slice(0, SHOP_STATUS_ORDER_READS)) {
      await compareShopPayment(h.shop, id, WAIT_MS);
    }
    h.orchestra.history.mockClear();
    const gone = page(h, ids[SHOP_STATUS_ORDER_READS]);
    const left = page(h, ids[SHOP_STATUS_ORDER_READS + 1]);
    const stays = page(h, ids[SHOP_STATUS_ORDER_READS + 1]);
    await vi.advanceTimersByTimeAsync(0);
    const last = page(h);
    await pass(h, 1_000);
    gone.leave();
    left.leave();
    await pass(h, SHOP_HISTORY_INTERVAL_MS - 1_000);
    const asked = h.orchestra.history.mock.calls.map(([bolt11]) => bolt11 as unknown);
    expect(asked).toEqual(['lnbc3', 'lnbc21u1test']);
    expect([gone, left, stays, last].map(({ isOver }) => isOver())).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it('is over when the payment was paid while it waited for its turn', async () => {
    const h = await seeded();
    h.orchestra.history.mockResolvedValue({ ok: true, orders: [], full: true });
    for (const id of await others(h, SHOP_STATUS_ORDER_READS)) {
      await compareShopPayment(h.shop, id, WAIT_MS);
    }
    h.orchestra.history.mockClear();
    const { isOver } = page(h);
    await pass(h, 1_000);
    await h.shop.settleNotice(PAYMENT_HASH);
    await pass(h, SHOP_HISTORY_INTERVAL_MS);
    expect(isOver()).toBe(true);
    expect(h.orchestra.history).not.toHaveBeenCalled();
  });

  it('asks nobody any more once the page left', async () => {
    const h = await seeded();
    h.verify.set(PAYMENT_HASH, 'failed');
    h.orchestra.history.mockResolvedValue({ ok: false, reason: 'error' });
    const failing = page(h);
    await vi.advanceTimersByTimeAsync(0);
    failing.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(failing.isOver()).toBe(true);
    // In the rest after the last read, too.
    const resting = page(h);
    await vi.advanceTimersByTimeAsync(0);
    resting.leave();
    await pass(h, 30_000);
    expect(resting.isOver()).toBe(true);
    expect(h.verifyReads.calls).toBe(1);
    // A page that left before it asked.
    const gone = new AbortController();
    gone.abort();
    await confirmShopPayment(h.shop, PAYMENT_ID, gone.signal);
    expect(h.verifyReads.calls).toBe(1);
  });
});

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
    const ids = await others(h, SHOP_STATUS_ORDER_READS);
    const askAll = async (): Promise<void> => {
      for (const id of [PAYMENT_ID, ...ids]) {
        await compareShopPayment(h.shop, id, WAIT_MS);
      }
      await vi.advanceTimersByTimeAsync(0);
    };
    await askAll();
    expect(h.orchestra.history).toHaveBeenCalledTimes(SHOP_STATUS_ORDER_READS);
    h.clock.now += SHOP_HISTORY_INTERVAL_MS - 1;
    await askAll();
    expect(h.orchestra.history).toHaveBeenCalledTimes(SHOP_STATUS_ORDER_READS);
    // The settlement is read for each of them all the same.
    expect(h.verifyReads.calls).toBe(2 * (ids.length + 1));
    h.clock.now += 1 + SHOP_STATUS_REST_MS;
    await askAll();
    expect(h.orchestra.history).toHaveBeenCalledTimes(2 * SHOP_STATUS_ORDER_READS);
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
