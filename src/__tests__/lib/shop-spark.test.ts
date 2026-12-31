import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NO_SHOP_SPARK,
  viewerShopSpark,
  type ShopSparkLookup,
  type ViewerShopSparkDeps,
} from '@/lib/shop-spark';
import { encodeSparkAddress } from '@/lib/spark-address';
import type { SparkViewer, SparkViewerTransfer } from '@/lib/spark-viewer';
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
        amountSats: 2100,
        createdAt: new Date(NOW - 1_000),
        state: 'final',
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

  it('keeps a missing creation time as null', async () => {
    expect(await find(page(transfer({ createdTime: undefined })))).toMatchObject({
      transfer: { createdAt: null },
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
