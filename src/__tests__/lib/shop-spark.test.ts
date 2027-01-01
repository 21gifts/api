import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest';
import {
  NO_SHOP_SPARK,
  viewerShopSpark,
  type ShopSparkLookup,
  type ShopSparkWatch,
  type ViewerShopSparkDeps,
} from '@/lib/shop-spark';
import { encodeSparkAddress } from '@/lib/spark-address';
import type { SparkViewer, SparkViewerEvent, SparkViewerTransfer } from '@/lib/spark-viewer';
import { WALLET_PUBKEY } from '@/__tests__/helpers/wallet-lnurl';

const NOW = Date.parse('2026-10-14T12:00:00.000Z');
const PAYER_PUBKEY = `03${'ab'.repeat(32)}`;
const TRANSFER = '01900000-0000-7000-8000-000000000001';
const AFTER = new Date(NOW - 3_600_000);

/** Bytes of a hex key. */
function bytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** A transfer to the shop's wallet as the viewer returns it. */
function transfer(over: Partial<SparkViewerTransfer> = {}): SparkViewerTransfer {
  return {
    id: TRANSFER.toUpperCase(),
    senderIdentityPublicKey: bytes(PAYER_PUBKEY),
    receiverIdentityPublicKey: bytes(WALLET_PUBKEY),
    status: 2,
    totalValue: 2100,
    createdTime: new Date(NOW - 1_000),
    updatedTime: undefined,
    type: 2,
    sparkInvoice: '',
    senders: [],
    receivers: [],
    leaves: [],
    ...over,
  };
}

/** A page of other transfers. */
function others(count: number): SparkViewerTransfer[] {
  return Array.from({ length: count }, (_, i) => transfer({ id: `other-${i}` }));
}

type Transfers = SparkViewer['transfers'];

/** The reader over one viewer. */
function reader(
  transfers: Transfers,
  over: Partial<ViewerShopSparkDeps> = {},
): ReturnType<typeof viewerShopSpark> {
  return viewerShopSpark({
    viewer: { transfers } as SparkViewer,
    now: () => NOW,
    ...over,
  });
}

/** Read the transfer with ten seconds left. */
function find(transfers: Transfers, over?: Partial<ViewerShopSparkDeps>): Promise<ShopSparkLookup> {
  return reader(transfers, over).find(WALLET_PUBKEY, TRANSFER, AFTER, NOW + 10_000);
}

/** One page with the given transfers. */
function page(...rows: SparkViewerTransfer[]): Transfers {
  return async () => ({ transfers: rows, offset: rows.length, rawCount: rows.length });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('NO_SHOP_SPARK', () => {
  it('reads nothing', async () => {
    NO_SHOP_SPARK.walletRead('account', WALLET_PUBKEY, true);
    expect(await NO_SHOP_SPARK.readable(WALLET_PUBKEY)).toBe(false);
    expect(await NO_SHOP_SPARK.find(WALLET_PUBKEY, TRANSFER, AFTER, NOW)).toEqual({
      kind: 'unavailable',
    });
    expect(await NO_SHOP_SPARK.findAll(WALLET_PUBKEY, [TRANSFER], AFTER, NOW)).toEqual(
      new Map([[TRANSFER, { kind: 'unavailable' }]]),
    );
  });

  it('follows no wallet', () => {
    expect(NO_SHOP_SPARK.watch(watched())).toBe(false);
    NO_SHOP_SPARK.unwatch(WALLET_PUBKEY, 'payment');
  });
});

/** A payment to follow for an hour. */
function watched(over: Partial<ShopSparkWatch> = {}): ShopSparkWatch & {
  onConnected: Mock<() => void>;
  onTransfer: Mock<(transferId: string) => void>;
} {
  return {
    accountId: 'account',
    walletPubkey: WALLET_PUBKEY,
    paymentId: 'payment',
    untilMs: NOW + 3_600_000,
    seen: false,
    clientKey: 'ip:192.0.2.1',
    ...over,
    onConnected: vi.fn(),
    onTransfer: vi.fn(),
  };
}

describe('viewerShopSpark.watch', () => {
  interface OpenStream {
    walletPubkey: string;
    signal: AbortSignal;
    onEvent: (event: SparkViewerEvent) => void;
    end: () => void;
    fail: (error: unknown) => void;
  }

  /** A reader whose viewer hands every opened stream to the test. */
  function streams(): { spark: ReturnType<typeof viewerShopSpark>; opened: OpenStream[] } {
    vi.useFakeTimers({ now: NOW });
    const opened: OpenStream[] = [];
    const viewer = {
      watchTransfers: (input: Omit<OpenStream, 'end' | 'fail'>) =>
        new Promise<void>((end, fail) => {
          opened.push({ ...input, end, fail });
        }),
    } as unknown as SparkViewer;
    return { spark: viewerShopSpark({ viewer, now: Date.now }), opened };
  }

  let warn: MockInstance;
  const events = (): Record<string, unknown>[] =>
    warn.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('opens one stream per wallet and tells each payment that it is open', async () => {
    const { spark, opened } = streams();
    const one = watched();
    const two = watched({ paymentId: 'second' });
    expect(spark.watch(one)).toBe(false);
    expect(spark.watch(two)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.walletPubkey).toBe(WALLET_PUBKEY);
    opened[0]?.onEvent({ kind: 'connected' });
    expect(one.onConnected).toHaveBeenCalledTimes(1);
    expect(two.onConnected).toHaveBeenCalledTimes(1);
    expect(spark.watch(watched({ paymentId: 'third' }))).toBe(true);
    opened[0]?.onEvent({ kind: 'transfer', transferId: TRANSFER });
    expect(one.onTransfer.mock.calls).toEqual([[TRANSFER]]);
    expect(two.onTransfer).not.toHaveBeenCalled();
    spark.watch(watched({ walletPubkey: PAYER_PUBKEY }));
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(2);
  });

  it('opens a broken stream again after growing pauses, and each opening catches up', async () => {
    const { spark, opened } = streams();
    const one = watched();
    spark.watch(one);
    await vi.advanceTimersByTimeAsync(0);
    opened[0]?.onEvent({ kind: 'connected' });
    opened[0]?.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(spark.watch(one)).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(opened).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(2);
    opened[1]?.fail(new Error('down'));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(opened).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(3);
    opened[2]?.onEvent({ kind: 'connected' });
    expect(one.onConnected).toHaveBeenCalledTimes(2);
    // After a stream that held, the pause is short again.
    await vi.advanceTimersByTimeAsync(30_000);
    opened[2]?.end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened).toHaveLength(4);
    expect(events()).toMatchObject([{ event: 'shop.spark.watch_failed', denied: false }]);
  });

  it('renews an open stream every five minutes and takes no event of the old one', async () => {
    const { spark, opened } = streams();
    const one = watched();
    spark.watch(one);
    await vi.advanceTimersByTimeAsync(0);
    // This operator sends no heartbeat, which its published source allows.
    opened[0]?.onEvent({ kind: 'connected' });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(opened).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(2);
    expect(opened[0]?.signal.aborted).toBe(true);
    opened[0]?.onEvent({ kind: 'transfer', transferId: TRANSFER });
    expect(one.onTransfer).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
  });

  it('opens a stream again that hangs while it opens', async () => {
    const { spark, opened } = streams();
    const one = watched();
    spark.watch(one);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(opened[0]?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened[0]?.signal.aborted).toBe(true);
    expect(events()).toMatchObject([{ event: 'shop.spark.watch_failed', denied: false }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened).toHaveLength(2);
    opened[1]?.onEvent({ kind: 'connected' });
    expect(one.onConnected).toHaveBeenCalledTimes(1);
  });

  it('opens a stream again that sends no first heartbeat although its operator sends them', async () => {
    const { spark, opened } = streams();
    spark.watch(watched());
    await vi.advanceTimersByTimeAsync(0);
    opened[0]?.onEvent({ kind: 'connected' });
    opened[0]?.onEvent({ kind: 'heartbeat' });
    opened[0]?.end();
    await vi.advanceTimersByTimeAsync(1_000);
    opened[1]?.onEvent({ kind: 'connected' });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(opened[1]?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened[1]?.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opened).toHaveLength(3);
    // The operator may have stopped sending them: the next stream stays open without.
    opened[2]?.onEvent({ kind: 'connected' });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(opened).toHaveLength(3);
    expect(events()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    // After a heartbeat they are expected again.
    opened[3]?.onEvent({ kind: 'connected' });
    opened[3]?.onEvent({ kind: 'heartbeat' });
    opened[3]?.end();
    await vi.advanceTimersByTimeAsync(4_000);
    opened[4]?.onEvent({ kind: 'connected' });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(opened[4]?.signal.aborted).toBe(true);
  });

  it('opens a stream again whose heartbeats stop, within seconds', async () => {
    const { spark, opened } = streams();
    const one = watched();
    spark.watch(one);
    await vi.advanceTimersByTimeAsync(0);
    opened[0]?.onEvent({ kind: 'connected' });
    for (let n = 0; n < 4; n += 1) {
      opened[0]?.onEvent({ kind: 'heartbeat' });
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(opened[0]?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(opened[0]?.signal.aborted).toBe(true);
    expect(events()).toMatchObject([{ event: 'shop.spark.watch_failed', denied: false }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened).toHaveLength(2);
    opened[1]?.onEvent({ kind: 'connected' });
    expect(one.onConnected).toHaveBeenCalledTimes(2);
  });

  it('ends the stream, or the pause before it, with the last payment', async () => {
    const { spark, opened } = streams();
    spark.watch(watched());
    spark.watch(watched({ paymentId: 'second' }));
    await vi.advanceTimersByTimeAsync(0);
    spark.unwatch(WALLET_PUBKEY, 'payment');
    spark.unwatch(WALLET_PUBKEY, 'payment');
    spark.unwatch(PAYER_PUBKEY, 'payment');
    expect(opened[0]?.signal.aborted).toBe(false);
    spark.unwatch(WALLET_PUBKEY, 'second');
    expect(opened[0]?.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(opened).toHaveLength(1);
    spark.watch(watched());
    await vi.advanceTimersByTimeAsync(0);
    opened[1]?.end();
    await vi.advanceTimersByTimeAsync(0);
    spark.unwatch(WALLET_PUBKEY, 'payment');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(opened).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('follows a payment until its latest time', async () => {
    const { spark, opened } = streams();
    spark.watch(watched({ untilMs: NOW + 400_000 }));
    spark.watch(watched({ untilMs: NOW + 1 }));
    await vi.advanceTimersByTimeAsync(0);
    opened[0]?.onEvent({ kind: 'connected' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(opened).toHaveLength(2);
    opened[1]?.onEvent({ kind: 'connected' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(opened).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends the evidence of a readable wallet when the operator refuses the viewer', async () => {
    const { spark, opened } = streams();
    spark.walletRead('account', WALLET_PUBKEY, true);
    spark.watch(watched());
    await vi.advanceTimersByTimeAsync(0);
    opened[0]?.fail(Object.assign(new Error('no read access'), { code: 7 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(await spark.readable(WALLET_PUBKEY)).toBe(false);
    expect(events()).toMatchObject([
      { event: 'shop.spark.watch_failed', denied: true },
      { event: 'shop.alert.spark_unreadable', accountId: 'account' },
    ]);
  });

  it('goes on trying, at least once a minute, when no viewer can follow the wallet', async () => {
    vi.useFakeTimers({ now: NOW });
    const spark = reader(page(), { now: Date.now });
    spark.watch(watched());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(events().map((row) => row['event'])).toEqual([
      'shop.spark.watch_failed',
      'shop.spark.watch_failed',
      'shop.spark.watch_failed',
    ]);
    // Pauses of 4, 8, 16, 32, and then 60 seconds.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events()).toHaveLength(7);
    for (let n = 8; n <= 11; n += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(events()).toHaveLength(n);
    }
  });

  /** Wallet number `n`. */
  const wallet = (n: number): string => `02${n.toString(16).padStart(64, '0')}`;

  it('follows at most fifty wallets with a seen transfer and logs a defect for one more', async () => {
    const { spark, opened } = streams();
    for (let n = 0; n <= 50; n += 1) {
      expect(spark.watch(watched({ walletPubkey: wallet(n), seen: true }))).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(50);
    expect(events()).toMatchObject([
      { event: 'shop.defect.spark_watch_full', paymentId: 'payment' },
    ]);
  });

  it('follows five wallets for the unseen reports of one client, the seen ones not counted', async () => {
    const { spark, opened } = streams();
    const report = (n: number, over: Partial<ShopSparkWatch> = {}): boolean =>
      spark.watch(watched({ walletPubkey: wallet(n), ...over }));
    for (let n = 0; n <= 5; n += 1) report(n);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(5);
    expect(events()).toMatchObject([{ event: 'shop.spark.watch_refused', paymentId: 'payment' }]);
    // Another client has places of its own, and so have reports without a client.
    report(6, { clientKey: 'ip:198.51.100.7' });
    report(7, { clientKey: null });
    // A report that was seen holds its place as a seen one, also when it is reported again.
    report(0, { seen: true });
    report(0);
    report(8);
    report(9);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.map((stream) => stream.walletPubkey)).toEqual(
      [0, 1, 2, 3, 4, 6, 7, 8].map(wallet),
    );
  });

  it('gives a seen transfer the place of the oldest unseen report when none is free', async () => {
    const { spark, opened } = streams();
    for (let n = 0; n < 50; n += 1) {
      const clientKey = `ip:198.51.100.${n}`;
      spark.watch(watched({ walletPubkey: wallet(n), clientKey, seen: n === 0 }));
    }
    spark.watch(watched({ walletPubkey: wallet(50), clientKey: 'ip:203.0.113.1' }));
    expect(events()).toMatchObject([{ event: 'shop.spark.watch_refused' }]);
    spark.watch(watched({ walletPubkey: wallet(51), seen: true }));
    // The wallet that lost its place gets a new stream once its transfer is seen, too.
    spark.watch(watched({ walletPubkey: wallet(1), seen: true }));
    await vi.advanceTimersByTimeAsync(0);
    const open = opened.filter((stream) => !stream.signal.aborted);
    expect(open).toHaveLength(50);
    expect(open.map((stream) => stream.walletPubkey)).toEqual(
      expect.arrayContaining([0, 1, 3, 51].map(wallet)),
    );
    expect(events()).toHaveLength(1);
    // The new stream of that wallet is still the one an unwatch ends.
    spark.unwatch(wallet(1), 'payment');
    expect(open.filter((stream) => stream.signal.aborted)).toMatchObject([
      { walletPubkey: wallet(1) },
    ]);
  });
});

describe('viewerShopSpark', () => {
  it('calls a wallet readable for ten minutes after a read returned data', async () => {
    let now = NOW;
    const transfers = vi.fn(page());
    const spark = reader(transfers, { now: () => now });
    expect(await spark.readable(WALLET_PUBKEY)).toBe(false);
    spark.walletRead('account', WALLET_PUBKEY, true);
    expect(await spark.readable(WALLET_PUBKEY)).toBe(true);
    expect(await spark.readable(PAYER_PUBKEY)).toBe(false);
    now += 600_000 - 1;
    expect(await spark.readable(WALLET_PUBKEY)).toBe(true);
    now += 1;
    expect(await spark.readable(WALLET_PUBKEY)).toBe(false);
    expect(transfers).not.toHaveBeenCalled();
  });

  it('ends the evidence with the first empty read and alerts once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const spark = reader(page());
    spark.walletRead('account', WALLET_PUBKEY, false);
    expect(warn).not.toHaveBeenCalled();
    spark.walletRead('account', WALLET_PUBKEY, true);
    spark.walletRead('account', WALLET_PUBKEY, false);
    spark.walletRead('account', WALLET_PUBKEY, false);
    expect(await spark.readable(WALLET_PUBKEY)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({
      event: 'shop.alert.spark_unreadable',
      accountId: 'account',
    });
    warn.mockRestore();
    spark.walletRead('account', WALLET_PUBKEY, true);
    expect(await spark.readable(WALLET_PUBKEY)).toBe(true);
  });

  it('finds a transfer to the wallet by its ID, without regard to case', async () => {
    const transfers = vi.fn(page(...others(2), transfer()));
    expect(await find(transfers)).toEqual({
      kind: 'found',
      transfer: {
        id: TRANSFER,
        incoming: true,
        sparkInvoice: null,
        amountSats: 2100,
        createdAt: new Date(NOW - 1_000),
        state: 'final',
        expiresAt: null,
      },
    });
    expect(transfers).toHaveBeenCalledWith({
      sparkAddress: encodeSparkAddress(WALLET_PUBKEY),
      limit: 100,
      offset: 0,
      createdAfter: AFTER,
    });
  });

  it.each([
    [0, 'settling'],
    [1, 'settling'],
    [2, 'final'],
    [3, 'final'],
    [4, 'final'],
    [5, 'final'],
    [6, 'returned'],
    [7, 'returned'],
    [8, 'settling'],
    [9, 'final'],
    [10, 'final'],
    [11, 'settling'],
    [-1, 'settling'],
  ])('reads transfer status %i as %s', async (status, state) => {
    expect(await find(page(transfer({ status })))).toMatchObject({ transfer: { state } });
  });

  it('marks an outgoing transfer and another transfer type as not incoming', async () => {
    const outgoing = transfer({
      senderIdentityPublicKey: bytes(WALLET_PUBKEY),
      receiverIdentityPublicKey: bytes(PAYER_PUBKEY),
    });
    for (const row of [outgoing, transfer({ type: 30 })]) {
      expect(await find(page(row))).toMatchObject({ transfer: { incoming: false } });
    }
  });

  it('passes on the Spark invoice a transfer paid', async () => {
    expect(await find(page(transfer({ sparkInvoice: 'spark1invoice' })))).toMatchObject({
      transfer: { incoming: true, sparkInvoice: 'spark1invoice' },
    });
  });

  it('keeps a missing creation time as null', async () => {
    expect(await find(page(transfer({ createdTime: undefined })))).toMatchObject({
      transfer: { createdAt: null },
    });
  });

  it('passes on the expiry a transfer names, and takes the epoch for none', async () => {
    const expiryTime = new Date(NOW + 60_000);
    expect(await find(page(transfer({ expiryTime })))).toMatchObject({
      transfer: { expiresAt: expiryTime },
    });
    // The operator stores the epoch for a transfer that was sent without one.
    expect(await find(page(transfer({ expiryTime: new Date(0) })))).toMatchObject({
      transfer: { expiresAt: null },
    });
  });

  it('decides nothing about a transfer whose facts cannot be read', async () => {
    const row = transfer({ senderIdentityPublicKey: new Uint8Array() });
    expect(await find(page(row))).toEqual({ kind: 'unavailable' });
  });

  it('answers not found after the last page and pages on after a full one', async () => {
    expect(await find(page(...others(3)))).toEqual({ kind: 'not_found' });
    const transfers = vi.fn<Transfers>(async ({ offset }) =>
      offset === 0
        ? { transfers: others(100), offset: 100, rawCount: 100 }
        : { transfers: [transfer()], offset: 101, rawCount: 1 },
    );
    expect(await find(transfers)).toMatchObject({ kind: 'found' });
    expect(transfers.mock.calls.map(([input]) => input.offset)).toEqual([0, 100]);
  });

  it('finds several transfers with one read and keeps them when a later page fails', async () => {
    const all = (transfers: Transfers): Promise<ReadonlyMap<string, ShopSparkLookup>> =>
      reader(transfers).findAll(
        WALLET_PUBKEY,
        [TRANSFER, 'other-1', 'unknown'],
        AFTER,
        NOW + 10_000,
      );
    const one = vi.fn(page(...others(2), transfer()));
    const found = await all(one);
    expect(one).toHaveBeenCalledTimes(1);
    expect([...found].map(([id, lookup]) => [id, lookup.kind])).toEqual([
      [TRANSFER, 'found'],
      ['other-1', 'found'],
      ['unknown', 'not_found'],
    ]);
    const broken = await all(async ({ offset }) => {
      if (offset > 0) throw new Error('down');
      return { transfers: [...others(99), transfer()], offset: 100, rawCount: 100 };
    });
    expect(broken.get(TRANSFER)).toMatchObject({ kind: 'found' });
    expect(broken.get('unknown')).toEqual({ kind: 'unavailable' });
  });

  it('stops when the offset does not advance', async () => {
    const transfers = vi.fn<Transfers>(async () => ({
      transfers: others(100),
      offset: 0,
      rawCount: 100,
    }));
    expect(await find(transfers)).toEqual({ kind: 'not_found' });
    expect(transfers).toHaveBeenCalledTimes(1);
  });

  it('decides nothing after five full pages', async () => {
    const transfers = vi.fn<Transfers>(async ({ offset }) => ({
      transfers: others(100),
      offset: offset + 100,
      rawCount: 100,
    }));
    expect(await find(transfers)).toEqual({ kind: 'unavailable' });
    expect(transfers).toHaveBeenCalledTimes(5);
  });

  it('decides nothing when the read fails or passes its deadline', async () => {
    expect(await find(async () => Promise.reject(new Error('down')))).toEqual({
      kind: 'unavailable',
    });
    vi.useFakeTimers();
    const slow = find(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await slow).toEqual({ kind: 'unavailable' });
    vi.useRealTimers();
    const transfers = vi.fn(page(transfer()));
    expect(await reader(transfers).find(WALLET_PUBKEY, TRANSFER, AFTER, NOW)).toEqual({
      kind: 'unavailable',
    });
    expect(transfers).not.toHaveBeenCalled();
  });

  it('reads through the viewer the wallet granted while retired viewers exist', async () => {
    const current = vi.fn(page());
    const granted = { transfers: page(transfer()) } as SparkViewer;
    const viewerFor = vi.fn(async (): Promise<SparkViewer | null> => granted);
    const chooser = { hasRetiredViewers: true, viewerFor, forget: () => undefined };
    expect(await find(current, { previousWalletViewer: chooser })).toMatchObject({ kind: 'found' });
    expect(viewerFor).toHaveBeenCalledWith({
      sparkAddress: encodeSparkAddress(WALLET_PUBKEY),
      walletPubkey: WALLET_PUBKEY,
      current: true,
    });
    expect(current).not.toHaveBeenCalled();
    // No viewer reads the wallet: that is no statement about the transfer.
    viewerFor.mockResolvedValueOnce(null);
    expect(await find(current, { previousWalletViewer: chooser })).toEqual({ kind: 'unavailable' });
  });

  it('reads through the current viewer without retired viewers', async () => {
    const viewerFor = vi.fn();
    for (const previousWalletViewer of [
      { hasRetiredViewers: false, viewerFor, forget: () => undefined },
      { transfers: page() } as SparkViewer,
    ]) {
      expect(await find(page(transfer()), { previousWalletViewer })).toMatchObject({
        kind: 'found',
      });
    }
    expect(viewerFor).not.toHaveBeenCalled();
  });
});
