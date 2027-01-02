import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { FakeSocketFactory, type FakeSocket } from '@/__tests__/helpers/fake-relay-socket';
import {
  AMOUNT_IN,
  DEPOSIT_USDC,
  DEPOSIT_USDT,
  OFFER_ETH,
  OFFER_USDC,
  OFFER_USDT,
  OTHER_QUOTE_ID,
  PAYMENT_ID,
  POLYGON_USDC,
  POLYGON_USDT,
  QUOTE_ID,
  T0,
  getPayment,
  getProof,
  harness,
  insertProofs,
  loggedEvents,
  offerRow,
  proofRow,
  proofsOf,
  receiptJson,
  seed,
  transferLog,
  txHash,
  uid,
  type Harness,
} from '@/__tests__/helpers/shop-proof-fixture';
import { ERC20_TRANSFER_TOPIC } from '@/lib/evm-transfer';
import { startShopEvmEvents } from '@/lib/shop-evm-events';
import type { ShopProofLookup } from '@/lib/shop-payment-store';

const H1 = txHash('a1');
const H2 = txHash('a2');
/** An order as the status read and the history name it. */
const ORDER = {
  quoteId: 'q-usdt-pol',
  sourceTxHash: H1,
  recoveredFromOperationId: null,
  supersededByOperationId: null as string | null,
};
/** What a proof with an order that is still followed holds. */
const ORDERED = {
  providerOrder: 'o1',
  orderStatus: 'processing',
  orderFoundAt: new Date(T0),
  nextStatusAt: new Date(T0 + 10_000),
};

/** One open order stream. */
interface OrderStream {
  orderId: string;
  opened: () => void;
  status: (status: string) => void;
  end: () => void;
  isEnded: boolean;
}

/** The harness with fake sockets and fake order streams. */
interface EventHarness extends Harness {
  factory: FakeSocketFactory;
  streams: OrderStream[];
  /** Start the event path and let it read. */
  start: () => Promise<void>;
  stop: () => void;
}

let warn: MockInstance;
let running: { stop: () => void }[] = [];

beforeEach(() => {
  // `setImmediate` stays real: `settle` lets every promise finish with it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  running = [];
});

afterEach(() => {
  running.forEach((events) => events.stop());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Let all work that waits for no timer finish. */
async function settle(): Promise<void> {
  for (let n = 0; n < 30; n += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Let time pass. */
async function pass(h: Harness, ms: number): Promise<void> {
  h.clock.now += ms;
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

function eventHarness(options: { orchestra?: boolean } = {}): EventHarness {
  const h = harness(options);
  const factory = new FakeSocketFactory();
  const streams: OrderStream[] = [];
  Object.assign(h.orchestra, {
    follow: vi.fn(
      (
        orderId: string,
        listener: Pick<OrderStream, 'opened' | 'status'>,
        stop: AbortSignal,
      ): Promise<void> =>
        new Promise((resolve) => {
          const stream: OrderStream = {
            orderId,
            ...listener,
            isEnded: false,
            end: () => {
              stream.isEnded = true;
              resolve();
            },
          };
          stop.addEventListener('abort', stream.end);
          streams.push(stream);
        }),
    ),
  });
  let events: { stop: () => void } | undefined;
  return {
    ...h,
    factory,
    streams,
    start: async () => {
      events = startShopEvmEvents(h.shop, factory.create);
      running.push(events);
      await settle();
    },
    stop: () => events!.stop(),
  };
}

/** The payer got the details of an offer. */
async function issue(h: Harness, offerId = OFFER_USDT, atMs = h.clock.now): Promise<void> {
  await h.store.transaction((tx) => tx.markDetailIssued(offerId, atMs));
  await settle();
}

/** What was asked on a socket. */
function asked(socket: FakeSocket): { id: number; method: string; params: unknown[] }[] {
  return socket.sent.map((raw) => JSON.parse(raw) as never);
}

/** Open the socket, if it is not, and confirm everything that is asked on it. */
async function confirm(socket: FakeSocket): Promise<void> {
  socket.emit('open');
  await answer(socket);
}

/** Confirm every subscription asked so far; the node names it like the request. */
async function answer(socket: FakeSocket): Promise<void> {
  for (const { id, method } of asked(socket)) {
    if (method === 'eth_subscribe') {
      socket.emit('message', { data: JSON.stringify({ id, result: `0xs${id}` }) });
    }
  }
  await settle();
}

/** Deliver an event to the newest subscription of a kind. */
async function event(socket: FakeSocket, kind: 'logs' | 'newHeads', result: unknown) {
  const { id } = asked(socket)
    .filter(({ method, params }) => method === 'eth_subscribe' && params[0] === kind)
    .at(-1)!;
  socket.emit('message', {
    data: JSON.stringify({
      method: 'eth_subscription',
      params: { subscription: `0xs${id}`, result },
    }),
  });
  await settle();
}

/** A transfer to the USDT offer as the chain reports it. */
function usdtLog(hash = H1): Record<string, unknown> {
  return {
    ...transferLog(POLYGON_USDT, DEPOSIT_USDT, BigInt(AMOUNT_IN), 3),
    transactionHash: hash,
  };
}

function lookupRow(partial: Partial<ShopProofLookup> = {}): ShopProofLookup {
  return {
    id: uid(0x501),
    quoteId: QUOTE_ID,
    method: 'Polygon',
    asset: 'USDT',
    chainId: 137,
    hash: H1,
    nextTryAt: new Date(T0 + 10_000),
    tries: 0,
    doneAt: null,
    hexReceivedAt: null,
    createdAt: new Date(T0),
    ...partial,
  };
}

function logged(): unknown[] {
  return loggedEvents(warn).map((row) => row['event']);
}

/** Events that say that a change was not learned from its source. */
function defects(): unknown[] {
  return logged().filter((name) => String(name).startsWith('shop.defect.'));
}

describe('deposits', () => {
  it('learns a transfer from the chain, without a request or a tick, and submits it', async () => {
    const h = eventHarness();
    await seed(h);
    await h.start();
    expect(h.factory.sockets).toHaveLength(0);
    await issue(h);
    const socket = h.factory.last();
    expect(socket.url).toBe('wss://rpc.polygon.test');
    await confirm(socket);
    expect(asked(socket)).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_subscribe',
        params: [
          'logs',
          {
            address: POLYGON_USDT,
            topics: [ERC20_TRANSFER_TOPIC, null, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
          },
        ],
      },
    ]);
    // The payer named the hash before the chain knew it.
    await h.store.transaction((tx) => tx.insertLookup(lookupRow()));
    h.orchestra.submit.mockResolvedValueOnce({
      kind: 'order',
      orderId: 'o1',
      status: 'processing',
    });
    await event(socket, 'logs', usdtLog());
    expect(await proofsOf(h)).toEqual([
      expect.objectContaining({
        source: 'detected',
        txHash: H1,
        logIndex: 3,
        transferAmount: AMOUNT_IN,
        providerOrder: 'o1',
      }),
    ]);
    expect(h.orchestra.submit).toHaveBeenCalledTimes(1);
    expect(await getPayment(h)).toMatchObject({ status: 'accepted' });
    const row = await h.store.transaction((tx) => tx.findLookup(137, H1, QUOTE_ID));
    expect(row?.doneAt).toEqual(new Date(T0));
    // Nothing was missed, so nothing else was read.
    expect(h.orchestra.history).not.toHaveBeenCalled();
    expect(h.rpcCalls).toEqual([]);
    expect(defects()).toEqual([]);
  });

  it('takes no log that is not a transfer to the address', async () => {
    const h = eventHarness();
    await seed(h);
    await h.start();
    await issue(h);
    await confirm(h.factory.last());
    for (const raw of [
      null,
      { ...usdtLog(), topics: [] },
      { ...usdtLog(), transactionHash: '0x1' },
      { ...usdtLog(), transactionHash: 1 },
      { ...usdtLog(), removed: true },
      {
        ...transferLog(POLYGON_USDC, DEPOSIT_USDT, BigInt(AMOUNT_IN), 3),
        transactionHash: H1,
      },
      {
        ...transferLog(POLYGON_USDT, DEPOSIT_USDC, BigInt(AMOUNT_IN), 3),
        transactionHash: H1,
      },
    ]) {
      await event(h.factory.last(), 'logs', raw);
    }
    expect(await proofsOf(h)).toEqual([]);
    expect(logged()).toEqual([]);
  });

  it('reads once what came before a late subscription', async () => {
    const h = eventHarness();
    await seed(h, { nextHistoryAt: new Date(T0) });
    await issue(h);
    await h.store.transaction(async (tx) => {
      await tx.insertLookup(lookupRow());
      await tx.insertLookup(lookupRow({ id: uid(0x502), quoteId: OTHER_QUOTE_ID }));
    });
    h.clock.now = T0 + 5_000;
    h.rpc['eth_getTransactionReceipt'] = ([hash]) => ({
      result: receiptJson(String(hash), '0x1', [
        transferLog(POLYGON_USDT, DEPOSIT_USDT, BigInt(AMOUNT_IN), hash === H1 ? 3 : 4),
      ]),
    });
    h.orchestra.history.mockResolvedValue({
      ok: true,
      full: false,
      orders: [{ ...ORDER, id: 'o2', status: 'processing', sourceTxHash: H2 }],
    });
    // The restart knows the payment from the store.
    await h.start();
    await confirm(h.factory.last());
    expect((await proofsOf(h)).map((row) => [row.txHash, row.logIndex, row.source])).toEqual([
      [H1, 3, 'tx'],
      [H2, 4, 'detected'],
    ]);
    expect(h.orchestra.submit.mock.calls.map((call) => call[1])).toEqual([H1]);
    const other = await h.store.transaction((tx) => tx.findLookup(137, H1, OTHER_QUOTE_ID));
    expect(other).toMatchObject({ tries: 0, doneAt: null });
    expect(defects()).toEqual([]);
  });

  it('tries again when the orders could not be read, and stops trying at some time', async () => {
    const h = eventHarness();
    await seed(h, { nextHistoryAt: new Date(T0) });
    await issue(h);
    h.clock.now = T0 + 5_000;
    h.orchestra.history.mockResolvedValue({ ok: false, reason: 'budget' });
    await h.start();
    await confirm(h.factory.last());
    expect(h.orchestra.history).toHaveBeenCalledTimes(1);
    expect(logged()).toEqual(['shop.evm.event_failed']);
    await pass(h, 999);
    expect(h.orchestra.history).toHaveBeenCalledTimes(1);
    await pass(h, 1);
    expect(h.orchestra.history).toHaveBeenCalledTimes(2);
    for (let n = 0; n < 8; n += 1) {
      await pass(h, 32_000);
    }
    expect(h.orchestra.history).toHaveBeenCalledTimes(7);
  });

  it('reads no receipt on a chain without an endpoint, and subscribes nothing there', async () => {
    const h = eventHarness();
    await seed(h, { nextHistoryAt: new Date(T0) });
    const offerId = uid(0x209);
    await h.store.transaction((tx) =>
      tx.insertOffers([
        offerRow({
          id: offerId,
          asset: 'USDC',
          method: 'Optimism',
          chainId: 10,
          depositAddress: `0x${'77'.repeat(20)}`,
          providerRef: 'q-op',
        }),
      ]),
    );
    await issue(h, offerId);
    await issue(h);
    await insertProofs(
      h,
      proofRow({
        offerId,
        chainId: 10,
        source: 'detected',
        logIndex: null,
        nextReceiptAt: new Date(T0 + 1),
      }),
    );
    h.clock.now = T0 + 5_000;
    await h.start();
    expect(h.factory.sockets).toHaveLength(1);
    await confirm(h.factory.last());
    expect(h.orchestra.history).toHaveBeenCalledTimes(1);
    expect(h.rpcCalls).toEqual([]);
    // Both offers end at the same time.
    await pass(h, 120_000 + 30 * 60_000);
    expect(h.factory.last().closed).toBe(true);
  });

  it('follows an offer until no deposit to it is expected any more', async () => {
    const h = eventHarness();
    await seed(h);
    await h.start();
    await issue(h);
    await issue(h, OFFER_ETH);
    await issue(h, OFFER_USDC);
    expect(h.factory.sockets.map(({ url }) => url)).toEqual([
      'wss://rpc.polygon.test',
      'wss://rpc.eth.test',
    ]);
    await pass(h, 120_000 + 30 * 60_000);
    const opened = h.factory.sockets.length;
    await pass(h, 120_000);
    expect(h.factory.sockets).toHaveLength(opened);
    expect(h.factory.sockets.every(({ closed }) => closed)).toBe(true);
  });

  it('uses the WebSocket endpoint of the configuration', async () => {
    const h = eventHarness();
    Object.assign(h.shop.deps.config!, { evmWs: new Map([[137, 'wss://events.polygon.test/k']]) });
    await seed(h);
    await h.start();
    await issue(h);
    await issue(h, OFFER_ETH);
    expect(h.factory.sockets.map(({ url }) => url)).toEqual([
      'wss://events.polygon.test/k',
      'wss://rpc.eth.test',
    ]);
  });
});

describe('broadcast transactions', () => {
  const sent = {
    source: 'hex' as const,
    rawHex: 'ab',
    logIndex: null,
    sentAt: new Date(T0),
    nextReceiptAt: new Date(T0 + 30_000),
  };

  async function waiting(h: EventHarness): Promise<FakeSocket> {
    await seed(h);
    await h.start();
    await issue(h);
    await insertProofs(h, proofRow(sent));
    await settle();
    await confirm(h.factory.last());
    return h.factory.last();
  }

  it('reads the receipt with each new block, at most once a second, until it is there', async () => {
    const h = eventHarness();
    const socket = await waiting(h);
    expect(asked(socket).map(({ params }) => params[0])).toEqual(['logs', 'newHeads']);
    expect(h.rpcCalls).toHaveLength(1);
    await event(socket, 'newHeads', {});
    await event(socket, 'newHeads', {});
    expect(h.rpcCalls).toHaveLength(1);
    await pass(h, 1_000);
    expect(h.rpcCalls).toHaveLength(2);
    h.rpc['eth_getTransactionReceipt'] = () => ({
      result: receiptJson(H1, '0x1', [usdtLog()]),
    });
    await pass(h, 1_000);
    expect(h.rpcCalls).toHaveLength(2);
    await event(socket, 'newHeads', {});
    expect(h.rpcCalls).toHaveLength(3);
    expect(await getProof(h, uid(0x401))).toMatchObject({ logIndex: 3 });
    expect(h.orchestra.submit).toHaveBeenCalledTimes(1);
    expect(asked(socket).at(-1)).toMatchObject({ method: 'eth_unsubscribe', params: ['0xs2'] });
    expect(defects()).toEqual([]);
  });

  it('learns of a transaction that failed on chain', async () => {
    const h = eventHarness();
    const socket = await waiting(h);
    h.rpc['eth_getTransactionReceipt'] = () => ({ result: receiptJson(H1, '0x0', []) });
    await pass(h, 1_000);
    await event(socket, 'newHeads', {});
    expect(await getProof(h, uid(0x401))).toMatchObject({ result: 'refused' });
    expect(asked(socket).at(-1)).toMatchObject({ method: 'eth_unsubscribe', params: ['0xs2'] });
  });
});

describe('orders', () => {
  /** Start with a proof whose order is followed, and open its stream. */
  async function followed(h: EventHarness): Promise<OrderStream> {
    h.orchestra.status.mockResolvedValue({
      ok: true,
      order: { ...ORDER, id: 'o1', status: 'processing' },
    });
    await seed(h);
    await insertProofs(h, proofRow(ORDERED));
    await h.start();
    return h.streams[0]!;
  }

  it('applies the statuses of the order stream until one is final', async () => {
    const h = eventHarness();
    const stream = await followed(h);
    expect(stream.orderId).toBe('o1');
    stream.opened();
    await settle();
    expect(h.orchestra.status).toHaveBeenCalledTimes(1);
    stream.status('swapping');
    await settle();
    expect(await getProof(h, uid(0x401))).toMatchObject({
      orderStatus: 'swapping',
      result: 'accepted',
    });
    expect(await getPayment(h)).toMatchObject({ status: 'accepted' });
    expect(stream.isEnded).toBe(false);
    stream.status('refunded');
    await settle();
    expect(await getProof(h, uid(0x401))).toMatchObject({ result: 'refunded' });
    expect(await getPayment(h)).toMatchObject({ status: 'ended' });
    expect(stream.isEnded).toBe(true);
    // A late word of the ended stream changes and reads nothing.
    stream.status('processing');
    stream.opened();
    await pass(h, 120_000);
    expect(h.streams).toHaveLength(1);
    expect(h.orchestra.status).toHaveBeenCalledTimes(1);
    expect(defects()).toEqual([]);
  });

  it('opens a stream that ended again, later each time it does not open', async () => {
    const h = eventHarness();
    const first = await followed(h);
    first.opened();
    await settle();
    first.end();
    await settle();
    await pass(h, 999);
    expect(h.streams).toHaveLength(1);
    await pass(h, 1);
    expect(h.streams).toHaveLength(2);
    h.streams[1]!.end();
    await settle();
    await pass(h, 1_999);
    expect(h.streams).toHaveLength(2);
    await pass(h, 1);
    h.streams[2]!.opened();
    await settle();
    expect(h.orchestra.status).toHaveBeenCalledTimes(2);
  });

  it('opens the stream again when the status could not be read', async () => {
    const h = eventHarness();
    const stream = await followed(h);
    h.orchestra.status.mockResolvedValueOnce({ ok: false, reason: 'budget' });
    stream.opened();
    await settle();
    expect(stream.isEnded).toBe(true);
    expect(logged()).toEqual(['shop.evm.event_failed']);
    await pass(h, 1_000);
    expect(h.streams).toHaveLength(2);
  });

  it('follows the order that replaced an unfulfilled one', async () => {
    const h = eventHarness();
    const stream = await followed(h);
    stream.opened();
    await settle();
    h.orchestra.status.mockResolvedValueOnce({
      ok: true,
      order: { ...ORDER, id: 'o1', status: 'unfulfilled', supersededByOperationId: 'o9' },
    });
    h.orchestra.history.mockResolvedValue({
      ok: true,
      full: false,
      orders: [
        {
          ...ORDER,
          id: 'o9',
          status: 'processing',
          sourceTxHash: H2,
          recoveredFromOperationId: 'o1',
        },
      ],
    });
    stream.status('unfulfilled');
    await settle();
    expect(stream.isEnded).toBe(true);
    expect(h.streams.map(({ orderId }) => orderId)).toEqual(['o1', 'o9']);
    expect((await proofsOf(h)).map((row) => row.providerOrder)).toEqual(['o1', 'o9']);
    expect(defects()).toEqual([]);
  });

  it('leaves an order its proof no longer holds', async () => {
    const h = eventHarness();
    const stream = await followed(h);
    await h.store.transaction((tx) => tx.updateProof(uid(0x401), {}, { providerOrder: 'o2' }));
    await settle();
    expect(stream.isEnded).toBe(true);
    expect(h.streams.map(({ orderId }) => orderId)).toEqual(['o1', 'o2']);
  });

  it('follows an order without a status and one found at an unknown time', async () => {
    const h = eventHarness();
    await seed(h);
    await insertProofs(h, proofRow({ ...ORDERED, orderStatus: null, orderFoundAt: null }));
    await h.start();
    expect(h.streams).toHaveLength(1);
    // The watcher gives an order up after a day; it is looked at again then.
    await h.store.transaction((tx) => tx.updateProof(uid(0x401), {}, { nextStatusAt: null }));
    await pass(h, 24 * 60 * 60_000 + 60_000);
    expect(h.streams[0]!.isEnded).toBe(true);
  });
});

describe('start and stop', () => {
  it('reads everything again after a break of the database notifications', async () => {
    const h = eventHarness();
    await seed(h, { nextHistoryAt: new Date(T0) });
    await h.start();
    const original = h.store.signal.raise.bind(h.store.signal);
    vi.spyOn(h.store.signal, 'raise').mockImplementation(() => undefined);
    await issue(h);
    expect(h.factory.sockets).toHaveLength(0);
    h.store.signal.raiseAll();
    await settle();
    expect(h.factory.sockets).toHaveLength(1);
    original([PAYMENT_ID]);
  });

  it('tries again when the store fails', async () => {
    const h = eventHarness();
    await seed(h, { nextHistoryAt: new Date(T0) });
    await issue(h);
    vi.spyOn(h.store, 'transaction').mockRejectedValueOnce(new Error('db down'));
    await h.start();
    expect(h.factory.sockets).toHaveLength(0);
    expect(logged()).toEqual(['shop.evm.event_failed']);
    await pass(h, 1_000);
    expect(h.factory.sockets).toHaveLength(1);
  });

  it('closes everything at the end and hears nothing more', async () => {
    const h = eventHarness();
    await seed(h);
    await insertProofs(h, proofRow(ORDERED));
    await h.start();
    await issue(h);
    h.store.signal.raise([PAYMENT_ID]);
    h.stop();
    await settle();
    expect(h.factory.last().closed).toBe(true);
    expect(h.streams[0]!.isEnded).toBe(true);
    await issue(h, OFFER_ETH);
    await pass(h, 120_000);
    expect(h.factory.sockets).toHaveLength(1);
    expect(h.streams).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('follows nothing without stablecoins in the configuration', async () => {
    for (const options of [{ config: false }, { orchestra: false }]) {
      const h = harness(options);
      const listen = vi.spyOn(h.store.signal, 'listen');
      startShopEvmEvents(h.shop).stop();
      expect(listen).not.toHaveBeenCalled();
    }
  });

  it("opens the runtime's WebSocket by default", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: string) {
          urls.push(url);
        }
        addEventListener(): void {}
        close(): void {}
      },
    );
    const h = harness();
    await seed(h);
    running.push(startShopEvmEvents(h.shop));
    await issue(h);
    expect(urls).toEqual(['wss://rpc.polygon.test']);
  });
});
