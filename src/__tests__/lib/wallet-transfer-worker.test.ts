import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAuthStore, type Account } from '@/lib/auth/store';
import { PINNED, seedPinnedAccount, stagePendingRecovery } from '@/__tests__/helpers/recovery';
import type {
  PreviousWalletReader,
  PreviousWalletTarget,
  SparkViewer,
  SparkViewerTokenOwnerPage,
  SparkViewerTransfer,
} from '@/lib/spark-viewer';
import type { WalletTransferRecord, WalletTransferStore } from '@/lib/wallet-transfer-store';
import {
  runWalletTransferTick,
  startWalletTransferWorker,
  type WalletTransferWorkerDeps,
} from '@/lib/wallet-transfer-worker';

const OWNER = `02${'a'.repeat(64)}`;
const SHOP = `03${'b'.repeat(64)}`;
const MEMBER = `02${'c'.repeat(64)}`;
const NOW = Date.parse('2026-11-12T12:00:00.000Z');

function bytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
}

const noTokenTransactions = async () => ({
  transactions: [],
  hasNextPage: false,
  nextCursor: null,
  rawCount: 0,
});

const noTokenWrite = async (): Promise<void> => undefined;
const noFullSyncWrite = async (): Promise<void> => undefined;

function transfer(partial: Partial<SparkViewerTransfer> = {}): SparkViewerTransfer {
  return {
    id: 'transfer-1',
    senderIdentityPublicKey: bytes(OWNER),
    receiverIdentityPublicKey: bytes(SHOP),
    status: 5,
    totalValue: 21,
    createdTime: new Date('2026-11-12T10:00:00.000Z'),
    updatedTime: new Date('2026-11-12T10:01:00.000Z'),
    type: 2,
    sparkInvoice: 'spark1invoice',
    senders: [],
    receivers: [],
    leaves: [],
    ...partial,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('runWalletTransferTick', () => {
  it('pages, normalizes, stores balance and catches up a D-1 shop payment', async () => {
    const stored: WalletTransferRecord[] = [];
    const transferStore: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: null,
      }),
      upsertTransfer: async (row) => {
        stored.push(row);
        return {
          inserted: true,
          updated: false,
          shopPaymentBecameCompleted: true,
        };
      },
      upsertTokenTransaction: vi.fn(async () => undefined),
      markFullSync: vi.fn(async () => undefined),
      shopPaymentSats: vi.fn(async () => 500),
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: vi.fn(async () => true),
    };
    const transfers = vi
      .fn()
      .mockResolvedValueOnce({
        transfers: [
          transfer({
            createdTime: new Date('2026-11-11T10:00:00.000Z'),
            updatedTime: new Date('2026-11-11T10:01:00.000Z'),
          }),
        ],
        offset: 7,
        rawCount: 100,
      })
      .mockResolvedValueOnce({ transfers: [], offset: -1, rawCount: 100 });
    const tokenTransactions = vi.fn(async () => ({
      transactions: [0, 1, 5, 2, 3, 4, 10].map((status, index) => ({
        hash: String(index + 1)
          .padStart(2, '0')
          .repeat(32),
        status,
        createdTime: index === 0 ? new Date('2026-11-12T10:02:00.000Z') : undefined,
        expiryTime: undefined,
        tokenIdentifier: null,
        direction: 'in' as const,
        amount: '0',
        counterpartyPubkeys: [],
        inputCount: 0,
        resolvedInputCount: 0,
        sparkInvoices: [],
        type: 'unknown' as const,
      })),
      hasNextPage: false,
      nextCursor: null,
      rawCount: 100,
    }));
    const recordBalance = vi.fn(async () => undefined);
    const ping = vi.fn(async () => undefined);
    const account = {
      id: 'account',
      role: 'verified',
      username: 'alice',
      sparkPubkey: OWNER,
      sparkPubkeyVerifiedAt: NOW,
      isPlatform: false,
    } as Account;
    const failed = await runWalletTransferTick({
      viewer: { transfers, tokenTransactions, balance: async () => 34 },
      transfers: transferStore,
      balances: { recordBalance },
      auth: {
        getAccount: async () => account,
        hasRecoveryShareForVerifiedWallet: async () => true,
      },
      funding: {
        getByAccountId: async () => ({
          accountId: 'account',
          status: 'admitted',
          appliedAt: 1,
          decidedAt: 2,
          decidedBy: null,
          trialUtcDate: null,
          admittedAt: 2,
          note: null,
        }),
      },
      ping: {
        spendPing: { ping },
        lnurlServer: {
          baseUrl: 'https://lnurl.test',
          publicBaseUrl: 'https://21.gifts',
          host: '21.gifts',
        },
        messageStore: {
          latestLiveTopLevelMediaId: async () => 'message',
          getById: async () => ({ id: 'message', createdAt: new Date(NOW) }) as never,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => true },
        walletTransfers: transferStore,
        roster: {
          get: async () => ({ paymentsEnabled: true, recipients: [] }) as never,
        },
        fxSpot: { latest: async () => ({ rates: { USD: '100000' } }) as never },
      },
      now: () => NOW,
    });
    expect(failed.size).toBe(0);
    expect(transfers).toHaveBeenCalledTimes(2);
    expect(stored[0]).toMatchObject({
      direction: 'out',
      type: 'transfer',
      status: 'completed',
      amountSats: 21,
      counterpartyPubkey: SHOP,
      sparkInvoice: 'spark1invoice',
    });
    expect(recordBalance).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'account', walletPubkey: OWNER, balanceSats: 34 }),
    );
    expect(
      vi.mocked(transferStore.upsertTokenTransaction).mock.calls.map((call) => call[0].status),
    ).toEqual(['started', 'signed', 'revealed', 'finalized', 'cancelled', 'cancelled', 'unknown']);
    expect(ping).toHaveBeenCalledOnce();
    transfers.mockResolvedValueOnce({
      transfers: [transfer({ id: 'transfer-2' })],
      offset: -1,
      rawCount: 1,
    });
    await runWalletTransferTick({
      viewer: { transfers, tokenTransactions, balance: async () => 34 },
      transfers: transferStore,
      balances: { recordBalance },
      auth: {
        getAccount: async () => account,
        hasRecoveryShareForVerifiedWallet: async () => true,
      },
      funding: {
        getByAccountId: async () => ({
          accountId: 'account',
          status: 'admitted',
          appliedAt: 1,
          decidedAt: 2,
          decidedBy: null,
          trialUtcDate: null,
          admittedAt: 2,
          note: null,
        }),
      },
      ping: {
        spendPing: { ping },
        lnurlServer: {
          baseUrl: 'https://lnurl.test',
          publicBaseUrl: 'https://21.gifts',
          host: '21.gifts',
        },
        messageStore: {
          latestLiveTopLevelMediaId: async () => 'message',
          getById: async () => ({ id: 'message', createdAt: new Date(NOW) }) as never,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => true },
        walletTransfers: transferStore,
        roster: {
          get: async () => ({ paymentsEnabled: true, recipients: [] }) as never,
        },
        fxSpot: { latest: async () => ({ rates: { USD: '100000' } }) as never },
      },
      now: () => NOW,
    });
    expect(ping).toHaveBeenCalledOnce();
    expect(tokenTransactions).toHaveBeenCalledTimes(2);
  });

  it('keeps unresolved owner progress on timeout and withholds the full-sync watermark', async () => {
    vi.useFakeTimers();
    const upsertTokenTransaction = vi.fn(async () => undefined);
    const markFullSync = vi.fn(async () => undefined);
    const hasShopPayment = vi.fn(async () => true);
    const shopPaymentSats = vi.fn(async () => 500);
    const recordBalance = vi.fn(async () => undefined);
    const balance = vi.fn(async () => 34);
    const ping = vi.fn(async () => undefined);
    const baseTransaction = {
      hash: '11'.repeat(32),
      tokenIdentifier: null,
      direction: 'in' as const,
      amount: '21',
      counterpartyPubkeys: [] as string[],
      inputCount: 2,
      resolvedInputCount: 0,
      sparkInvoices: [] as string[],
      type: 'transfer' as const,
      status: 2,
      createdTime: undefined,
      expiryTime: undefined,
    };
    const resolvedTransaction = {
      ...baseTransaction,
      direction: 'out' as const,
      amount: '5',
      counterpartyPubkeys: [SHOP],
      resolvedInputCount: 2,
    };
    let lateResolved = false;
    let finishLate = (_page: SparkViewerTokenOwnerPage): void => undefined;
    const late = new Promise<SparkViewerTokenOwnerPage>((resolve) => {
      finishLate = resolve;
    }).then((page) => {
      lateResolved = true;
      return page;
    });
    const next = vi
      .fn<() => Promise<SparkViewerTokenOwnerPage>>()
      .mockResolvedValueOnce({
        transactions: [{ ...baseTransaction, resolvedInputCount: 1 }],
        done: false,
      })
      .mockImplementation(() => late);
    const deps: WalletTransferWorkerDeps = {
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: async () => ({
          transactions: [lateResolved ? resolvedTransaction : baseTransaction],
          hasNextPage: false,
          nextCursor: null,
          rawCount: 1,
          ...(lateResolved ? {} : { ownerResolution: { next } }),
        }),
        balance,
      },
      transfers: {
        listWallets: async () => [
          { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
        ],
        syncState: async () => ({
          newestCreatedAt: null,
          oldestPendingCreatedAt: null,
          pendingWithoutCreatedAt: false,
          lastFullSyncAt: null,
        }),
        upsertTransfer: async () => ({
          inserted: false,
          updated: false,
          shopPaymentBecameCompleted: false,
        }),
        upsertTokenTransaction,
        markFullSync,
        hasShopPayment,
        shopPaymentSats,
        shopPaymentPendingSats: async () => 0,
      },
      balances: { recordBalance },
      auth: {
        getAccount: async () =>
          ({
            id: 'account',
            role: 'verified',
            username: 'alice',
            sparkPubkey: OWNER,
            sparkPubkeyVerifiedAt: NOW,
            isPlatform: false,
          }) as Account,
        hasRecoveryShareForVerifiedWallet: async () => true,
      },
      funding: {
        getByAccountId: async () => ({
          accountId: 'account',
          status: 'admitted',
          appliedAt: 1,
          decidedAt: 2,
          decidedBy: null,
          trialUtcDate: null,
          admittedAt: 2,
          note: null,
        }),
      },
      ping: {
        spendPing: { ping },
        lnurlServer: {
          baseUrl: 'https://lnurl.test',
          publicBaseUrl: 'https://21.gifts',
          host: '21.gifts',
        },
        messageStore: {
          latestLiveTopLevelMediaId: async () => 'message',
          getById: async () => ({ id: 'message', createdAt: new Date(NOW) }) as never,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => true },
        walletTransfers: { hasShopPayment },
        roster: {
          get: async () => ({ paymentsEnabled: true, recipients: [] }) as never,
        },
        fxSpot: { latest: async () => ({ rates: { USD: '100000' } }) as never },
      },
      now: () => NOW,
    };

    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(upsertTokenTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'in', amount: '21', resolvedInputCount: 0 }),
    );
    expect(upsertTokenTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedInputCount: 1 }),
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(balance).toHaveBeenCalledOnce();
    expect(markFullSync).not.toHaveBeenCalled();

    const timedOutTick = runWalletTransferTick(deps);
    await vi.advanceTimersByTimeAsync(15_000);

    expect((await timedOutTick).size).toBe(0);
    expect(next).toHaveBeenCalledTimes(2);
    expect(balance).toHaveBeenCalledTimes(2);
    expect(markFullSync).not.toHaveBeenCalled();

    finishLate({ transactions: [resolvedTransaction], done: true });
    await vi.advanceTimersByTimeAsync(0);
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(shopPaymentSats).toHaveBeenCalled();
    expect(ping).toHaveBeenCalledOnce();
    expect(balance).toHaveBeenCalledTimes(3);
    expect(recordBalance).toHaveBeenCalledTimes(3);
    expect(markFullSync).toHaveBeenCalledOnce();
  });

  it('advances owner resolution once for every unresolved token page', async () => {
    const token = (hash: string, resolvedInputCount: number) => ({
      hash,
      tokenIdentifier: null,
      direction: resolvedInputCount === 0 ? ('in' as const) : ('out' as const),
      amount: resolvedInputCount === 0 ? '21' : '5',
      counterpartyPubkeys: resolvedInputCount === 0 ? [] : [SHOP],
      inputCount: 1,
      resolvedInputCount,
      sparkInvoices: [],
      type: 'transfer' as const,
      status: 2,
      createdTime: undefined,
      expiryTime: undefined,
    });
    const firstNext = vi.fn(async () => ({
      transactions: [token('11'.repeat(32), 1)],
      done: true,
    }));
    const secondNext = vi.fn(async () => ({
      transactions: [token('22'.repeat(32), 1)],
      done: true,
    }));
    const tokenTransactions = vi
      .fn()
      .mockResolvedValueOnce({
        transactions: [token('11'.repeat(32), 0)],
        hasNextPage: true,
        nextCursor: 'older',
        rawCount: 100,
        ownerResolution: { next: firstNext },
      })
      .mockResolvedValueOnce({
        transactions: [token('22'.repeat(32), 0)],
        hasNextPage: false,
        nextCursor: null,
        rawCount: 1,
        ownerResolution: { next: secondNext },
      });
    const markFullSync = vi.fn(noFullSyncWrite);
    const failed = await runWalletTransferTick({
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions,
        balance: async () => 0,
      },
      transfers: {
        listWallets: async () => [
          { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
        ],
        syncState: async () => ({
          newestCreatedAt: null,
          oldestPendingCreatedAt: null,
          pendingWithoutCreatedAt: false,
          lastFullSyncAt: null,
        }),
        upsertTransfer: async () => ({
          inserted: false,
          updated: false,
          shopPaymentBecameCompleted: false,
        }),
        upsertTokenTransaction: noTokenWrite,
        markFullSync,
        shopPaymentSats: async () => 0,
        shopPaymentPendingSats: async () => 0,
        hasShopPayment: async () => false,
      },
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });

    expect(failed.size).toBe(0);
    expect(firstNext).toHaveBeenCalledOnce();
    expect(secondNext).toHaveBeenCalledOnce();
    expect(markFullSync).toHaveBeenCalledOnce();
  });

  it('skips a wallet under backoff and records a safe failure reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => {
        throw new TypeError('contains spark1secret');
      },
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const base = {
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    };
    const skipped = await runWalletTransferTick(
      base,
      new Map([[`account\u0000${OWNER}`, NOW + 1]]),
    );
    expect(skipped.get(`account\u0000${OWNER}`)).toBe(false);
    const failed = await runWalletTransferTick(base);
    expect(failed.has(`account\u0000${OWNER}`)).toBe(true);
    const output = warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(output).toContain('TypeError');
    expect(output).not.toContain('spark1secret');
  });

  const catchUpRetry = async (recordedKind: 'daily' | 'welcome'): Promise<void> => {
    let now = NOW;
    let payoutRecorded = false;
    const markFullSync = vi.fn(async () => undefined);
    const recordBalance = vi.fn(async () => undefined);
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'retry-account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: null,
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync,
      shopPaymentSats: async () => 500,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => true,
    };
    const account = {
      id: 'retry-account',
      role: 'verified',
      username: 'alice',
      sparkPubkey: OWNER,
      sparkPubkeyVerifiedAt: NOW,
      isPlatform: false,
    } as Account;
    let pingAttempts = 0;
    const ping = vi.fn(async () => {
      pingAttempts += 1;
      return pingAttempts === 1
        ? ({ status: 'skipped', reason: 'not_ready' } as const)
        : pingAttempts === 2
          ? ({ status: 'failed' } as const)
          : ({ status: 'accepted' } as const);
    });
    const deps = {
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance },
      auth: {
        getAccount: async () => account,
        hasRecoveryShareForVerifiedWallet: async () => true,
      },
      funding: {
        getByAccountId: async () => ({
          accountId: account.id,
          status: 'admitted' as const,
          appliedAt: 1,
          decidedAt: 2,
          decidedBy: null,
          trialUtcDate: null,
          admittedAt: 2,
          note: null,
        }),
      },
      gifts: {
        listOutbound: async () =>
          payoutRecorded
            ? [
                {
                  paidAt: new Date(now),
                  amountSats: 1,
                  recipientWosUser: 'Alice@21.gifts',
                  kind: recordedKind,
                },
              ]
            : [],
      },
      ping: {
        spendPing: { ping },
        lnurlServer: {
          baseUrl: 'https://lnurl.test',
          publicBaseUrl: 'https://21.gifts',
          host: '21.gifts',
        },
        messageStore: {
          latestLiveTopLevelMediaId: async () => 'message',
          getById: async () => ({ id: 'message', createdAt: new Date(NOW) }) as never,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => true },
        walletTransfers: store,
        roster: {
          get: async () => ({ paymentsEnabled: true, recipients: [] }) as never,
        },
        fxSpot: { latest: async () => ({ rates: { USD: '100000' } }) as never },
      },
      now: () => now,
    };

    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(recordBalance).toHaveBeenCalledTimes(2);
    expect(markFullSync).toHaveBeenCalledTimes(2);
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledTimes(2);
    now += 120_001;
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledTimes(3);
    now += 86_400_000;
    payoutRecorded = true;
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledTimes(3);
  };

  it.each(['daily', 'welcome'] as const)(
    'retries a level-triggered catch-up until delivery succeeds, then treats a %s payout as paid for the UTC day',
    catchUpRetry,
  );

  const catchUpTestDeps = (
    now: () => number,
    ping: NonNullable<WalletTransferWorkerDeps['ping']['spendPing']>['ping'],
  ): WalletTransferWorkerDeps => {
    const account = {
      id: 'catch-up-retry-account',
      role: 'verified',
      username: 'alice',
      sparkPubkey: OWNER,
      sparkPubkeyVerifiedAt: NOW,
      isPlatform: false,
    } as Account;
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: account.id, sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(now()),
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 500,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => true,
    };
    return {
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => account,
        hasRecoveryShareForVerifiedWallet: async () => true,
      },
      funding: {
        getByAccountId: async () => ({
          accountId: account.id,
          status: 'admitted',
          appliedAt: 1,
          decidedAt: 2,
          decidedBy: null,
          trialUtcDate: null,
          admittedAt: 2,
          note: null,
        }),
      },
      gifts: { listOutbound: async () => [] },
      ping: {
        spendPing: { ping },
        lnurlServer: {
          baseUrl: 'https://lnurl.test',
          publicBaseUrl: 'https://21.gifts',
          host: '21.gifts',
        },
        messageStore: {
          latestLiveTopLevelMediaId: async () => 'message',
          getById: async () => ({ id: 'message', createdAt: new Date(now()) }) as never,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => true },
        walletTransfers: store,
        roster: {
          get: async () => ({ paymentsEnabled: true, recipients: [] }) as never,
        },
        fxSpot: { latest: async () => ({ rates: { USD: '100000' } }) as never },
      },
      now,
    };
  };

  it('claims one account-day before two wallets can send concurrent catch-up pings', async () => {
    const ping = vi.fn(async () => ({ status: 'accepted' as const }));
    const base = catchUpTestDeps(() => NOW, ping);
    const deps: WalletTransferWorkerDeps = {
      ...base,
      transfers: {
        ...base.transfers,
        listWallets: async () => [
          { accountId: 'catch-up-retry-account', sparkPubkey: OWNER, sparkAddress: 'spark1first' },
          { accountId: 'catch-up-retry-account', sparkPubkey: SHOP, sparkAddress: 'spark1second' },
        ],
      },
    };

    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledOnce();
  });

  it('reads the catch-up shop sum, roster, and stored spot once for one payout decision', async () => {
    const ping = vi.fn(async () => ({ status: 'accepted' as const }));
    const deps = catchUpTestDeps(() => NOW, ping);
    const shopPaymentSats = vi.fn(async () => 500);
    const getRoster = vi.fn(async () => ({ paymentsEnabled: true, recipients: [] }) as never);
    const latestSpot = vi.fn(async () => ({ rates: { USD: '100000' } }) as never);
    deps.transfers.shopPaymentSats = shopPaymentSats;
    deps.ping.roster = { get: getRoster };
    deps.ping.fxSpot = { latest: latestSpot };

    expect((await runWalletTransferTick(deps)).size).toBe(0);

    expect(ping).toHaveBeenCalledOnce();
    expect(shopPaymentSats).toHaveBeenCalledOnce();
    expect(getRoster).toHaveBeenCalledOnce();
    expect(latestSpot).toHaveBeenCalledOnce();
  });

  it('fails a catch-up ping closed when the roster or stored spot is omitted', async () => {
    const ping = vi.fn(async () => ({ status: 'accepted' as const }));
    const deps = catchUpTestDeps(() => NOW, ping);
    const shopPaymentSats = vi.fn(async () => 500);
    deps.transfers.shopPaymentSats = shopPaymentSats;
    delete deps.ping.roster;
    delete deps.ping.fxSpot;

    expect((await runWalletTransferTick(deps)).size).toBe(0);

    expect(ping).not.toHaveBeenCalled();
    expect(shopPaymentSats).toHaveBeenCalledOnce();
  });

  it('does not ping when the shop sum is below half the daily grant', async () => {
    const ping = vi.fn(async () => ({ status: 'accepted' as const }));
    const deps = catchUpTestDeps(() => NOW, ping);
    deps.transfers.shopPaymentSats = vi.fn(async () => 499);

    expect((await runWalletTransferTick(deps)).size).toBe(0);

    expect(ping).not.toHaveBeenCalled();
  });

  it('skips the account and gift reads when the window has no shop payment', async () => {
    const ping = vi.fn(async () => ({ status: 'accepted' as const }));
    const deps = catchUpTestDeps(() => NOW, ping);
    const getAccount = vi.fn(deps.auth.getAccount);
    const listOutbound = vi.fn(async () => []);
    deps.transfers.shopPaymentSats = vi.fn(async () => 0);
    deps.auth = { ...deps.auth, getAccount };
    deps.gifts = { listOutbound } as never;

    expect((await runWalletTransferTick(deps)).size).toBe(0);

    expect(ping).not.toHaveBeenCalled();
    expect(getAccount).not.toHaveBeenCalled();
    expect(listOutbound).not.toHaveBeenCalled();
  });

  it('drops a previous UTC day catch-up retry before attempting the new day', async () => {
    let now = Date.parse('2026-11-12T23:59:30.000Z');
    const failedAt = now;
    const ping = vi
      .fn<NonNullable<WalletTransferWorkerDeps['ping']['spendPing']>['ping']>()
      .mockResolvedValueOnce({ status: 'failed' })
      .mockResolvedValue({ status: 'accepted' });
    const deps = catchUpTestDeps(() => now, ping);

    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledOnce();

    now = Date.parse('2026-11-13T00:00:00.001Z');
    expect(now - failedAt).toBeLessThan(120_000);
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledTimes(2);
  });

  it('exponentially delays a second consecutive catch-up failure', async () => {
    let now = NOW;
    const attemptedAt: number[] = [];
    const ping = vi.fn<NonNullable<WalletTransferWorkerDeps['ping']['spendPing']>['ping']>(
      async () => {
        attemptedAt.push(now);
        return attemptedAt.length <= 2
          ? ({ status: 'failed' } as const)
          : ({ status: 'accepted' } as const);
      },
    );
    const deps = catchUpTestDeps(() => now, ping);

    expect((await runWalletTransferTick(deps)).size).toBe(0);
    now += 120_001;
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledTimes(2);

    now += 120_001;
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledTimes(2);

    now += 120_000;
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(ping).toHaveBeenCalledTimes(3);
    expect(attemptedAt[2]! - attemptedAt[1]!).toBeGreaterThan(attemptedAt[1]! - attemptedAt[0]!);
  });

  it.each([
    { label: 'Error', failure: new RangeError('unavailable'), reason: 'RangeError' },
    { label: 'non-Error', failure: 'unavailable', reason: 'unknown' },
  ])('logs and delays a catch-up retry after a $label failure', async ({ failure, reason }) => {
    let now = NOW;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'catch-up-account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: vi.fn(async () => 500),
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: vi.fn(async () => true),
    };
    const account = {
      id: 'catch-up-account',
      role: 'verified',
      username: 'alice',
      sparkPubkey: OWNER,
      sparkPubkeyVerifiedAt: NOW,
      isPlatform: false,
    } as Account;
    const getAccount = vi
      .fn<(accountId: string) => Promise<Account | undefined>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(account);
    const ping = vi.fn(async () => ({ status: 'accepted' as const }));
    const deps: WalletTransferWorkerDeps = {
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount,
        hasRecoveryShareForVerifiedWallet: async () => true,
      },
      funding: {
        getByAccountId: async () => ({
          accountId: account.id,
          status: 'admitted',
          appliedAt: 1,
          decidedAt: 2,
          decidedBy: null,
          trialUtcDate: null,
          admittedAt: 2,
          note: null,
        }),
      },
      gifts: { listOutbound: async () => [] },
      ping: {
        spendPing: { ping },
        lnurlServer: {
          baseUrl: 'https://lnurl.test',
          publicBaseUrl: 'https://21.gifts',
          host: '21.gifts',
        },
        messageStore: {
          latestLiveTopLevelMediaId: async () => 'message',
          getById: async () => ({ id: 'message', createdAt: new Date(NOW) }) as never,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => true },
        walletTransfers: store,
        roster: {
          get: async () => ({ paymentsEnabled: true, recipients: [] }) as never,
        },
        fxSpot: { latest: async () => ({ rates: { USD: '100000' } }) as never },
      },
      now: () => now,
    };

    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(
      warn.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>),
    ).toContainEqual(
      expect.objectContaining({
        event: 'wallet_transfer.catch_up_failed',
        accountId: account.id,
        reason,
      }),
    );

    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(getAccount).toHaveBeenCalledTimes(1);
    expect(ping).not.toHaveBeenCalled();

    now += 120_001;
    expect((await runWalletTransferTick(deps)).size).toBe(0);
    expect(getAccount).toHaveBeenCalledTimes(2);
    expect(ping).toHaveBeenCalledOnce();
  });

  it('continues catch-up eligibility without reading gifts when the account has no username', async () => {
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'nameless-account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 500,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => true,
    };
    const account = {
      id: 'nameless-account',
      role: 'verified',
      username: null,
      sparkPubkey: OWNER,
      sparkPubkeyVerifiedAt: NOW,
      isPlatform: false,
    } as Account;
    const listOutbound = vi.fn(async () => []);
    const getByAccountId = vi.fn(async () => ({
      accountId: account.id,
      status: 'admitted' as const,
      appliedAt: 1,
      decidedAt: 2,
      decidedBy: null,
      trialUtcDate: null,
      admittedAt: 2,
      note: null,
    }));
    const ping = vi.fn(async () => ({ status: 'accepted' as const }));

    const failed = await runWalletTransferTick({
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => account,
        hasRecoveryShareForVerifiedWallet: async () => true,
      },
      funding: { getByAccountId },
      gifts: { listOutbound },
      ping: {
        spendPing: { ping },
        lnurlServer: {
          baseUrl: 'https://lnurl.test',
          publicBaseUrl: 'https://21.gifts',
          host: '21.gifts',
        },
        messageStore: {
          latestLiveTopLevelMediaId: async () => 'message',
          getById: async () => ({ id: 'message', createdAt: new Date(NOW) }) as never,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => true },
        walletTransfers: store,
        roster: {
          get: async () => ({ paymentsEnabled: true, recipients: [] }) as never,
        },
        fxSpot: { latest: async () => ({ rates: { USD: '100000' } }) as never },
      },
      now: () => NOW,
    });

    expect(failed.size).toBe(0);
    expect(listOutbound).not.toHaveBeenCalled();
    expect(getByAccountId).toHaveBeenCalledWith(account.id);
    expect(ping).not.toHaveBeenCalled();
  });

  it('normalizes every transfer enum and ignores malformed or unrelated rows', async () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => undefined as never);
    const stored: WalletTransferRecord[] = [];
    const viewerTransfers = vi.fn(async () => ({
      transfers: [
        transfer({ id: 'preimage-insert', type: 0, status: 0, sparkInvoice: '' }),
        transfer({ id: 'cooperative-update', type: 1, status: 6 }),
        transfer({ id: 'transfer', type: 2, status: 7 }),
        transfer({ id: 'utxo', type: 3 }),
        transfer({ id: 'primary', type: 4 }),
        transfer({ id: 'counter-v3', type: 5 }),
        transfer({ id: 'swap', type: 30 }),
        transfer({ id: 'counter', type: 40 }),
        transfer({ id: 'unknown', type: 999 }),
        transfer({
          id: 'old-shop',
          createdTime: new Date('2026-11-11T10:00:00.000Z'),
          updatedTime: undefined,
        }),
        transfer({
          id: 'incoming',
          senderIdentityPublicKey: bytes(SHOP),
          receiverIdentityPublicKey: bytes(OWNER),
          createdTime: undefined,
          updatedTime: undefined,
        }),
        transfer({
          id: 'multi-party',
          senderIdentityPublicKey: bytes(MEMBER),
          receiverIdentityPublicKey: bytes(MEMBER),
          totalValue: 999,
          senders: [
            { id: 'sender-owner', identityPublicKey: bytes(OWNER) },
            { id: 'sender-member', identityPublicKey: bytes(MEMBER) },
          ],
          receivers: [
            { id: 'receiver-shop', identityPublicKey: bytes(SHOP), amountSats: 34, status: 5 },
            { id: '', identityPublicKey: bytes(MEMBER), amountSats: 0, status: 6 },
          ],
          leaves: [
            { senderId: 'sender-owner', receiverId: 'receiver-shop', value: 13 },
            { senderId: 'sender-owner', receiverId: 'receiver-shop', value: 21 },
            { senderId: 'sender-member', receiverId: 'receiver-shop', value: 55 },
          ],
        }),
        transfer({
          id: 'multi-out-no-leaves',
          senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
          receivers: [
            { id: 'receiver-shop', identityPublicKey: bytes(SHOP), amountSats: 8, status: 5 },
          ],
          leaves: [],
        }),
        transfer({
          id: 'multi-incoming',
          senderIdentityPublicKey: bytes(MEMBER),
          receiverIdentityPublicKey: bytes(MEMBER),
          totalValue: 999,
          senders: [{ id: 'sender-shop', identityPublicKey: bytes(SHOP) }],
          receivers: [
            {
              id: 'receiver-owner-a',
              identityPublicKey: bytes(OWNER),
              amountSats: 999,
              status: 6,
            },
            {
              id: 'receiver-owner-b',
              identityPublicKey: bytes(OWNER),
              amountSats: 777,
              status: 6,
            },
            { id: 'receiver-member', identityPublicKey: bytes(MEMBER), amountSats: 21, status: 5 },
          ],
          leaves: [
            { senderId: 'sender-shop', receiverId: 'receiver-owner-a', value: 13 },
            { senderId: 'sender-shop', receiverId: 'receiver-owner-b', value: 8 },
            { senderId: 'sender-shop', receiverId: 'receiver-member', value: 21 },
          ],
        }),
        transfer({
          id: 'multi-returned',
          senders: [{ id: 'sender-shop', identityPublicKey: bytes(SHOP) }],
          receivers: [
            { id: 'receiver-owner', identityPublicKey: bytes(OWNER), amountSats: 1, status: 7 },
          ],
          leaves: [{ senderId: 'sender-shop', receiverId: 'receiver-owner', value: 1 }],
        }),
        transfer({
          id: 'multi-pending',
          senders: [{ id: 'sender-shop', identityPublicKey: bytes(SHOP) }],
          receivers: [
            {
              id: 'receiver-owner-complete',
              identityPublicKey: bytes(OWNER),
              amountSats: 20,
              status: 6,
            },
            {
              id: 'receiver-owner-pending',
              identityPublicKey: bytes(OWNER),
              amountSats: 20,
              status: 1,
            },
          ],
          leaves: [
            { senderId: 'sender-shop', receiverId: 'receiver-owner-complete', value: 1 },
            { senderId: 'sender-shop', receiverId: 'receiver-owner-pending', value: 1 },
          ],
        }),
        ...(
          [
            ['multi-out-cancelled', 5, 7],
            ['multi-out-expired', 6, 5],
            ['multi-out-returned', 7, 5],
          ] as const
        ).map(([id, aggregateStatus, receiverStatus]) =>
          transfer({
            id,
            status: aggregateStatus,
            senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
            receivers: [
              {
                id: 'receiver-shop',
                identityPublicKey: bytes(SHOP),
                amountSats: 1,
                status: receiverStatus,
              },
            ],
            leaves: [{ senderId: 'sender-owner', receiverId: 'receiver-shop', value: 1 }],
          }),
        ),
        transfer({
          id: 'unrelated',
          senderIdentityPublicKey: bytes(SHOP),
          receiverIdentityPublicKey: bytes(MEMBER),
        }),
        transfer({
          id: 'overflow-leaves',
          senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
          receivers: [
            { id: 'receiver-shop', identityPublicKey: bytes(SHOP), amountSats: 1, status: 5 },
          ],
          leaves: [
            {
              senderId: 'sender-owner',
              receiverId: 'receiver-shop',
              value: Number.MAX_SAFE_INTEGER,
            },
            { senderId: 'sender-owner', receiverId: 'receiver-shop', value: 1 },
          ],
        }),
        transfer({
          id: 'negative-leaf',
          senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
          receivers: [
            { id: 'receiver-shop', identityPublicKey: bytes(SHOP), amountSats: 1, status: 5 },
          ],
          leaves: [{ senderId: 'sender-owner', receiverId: 'receiver-shop', value: -1 }],
        }),
        transfer({
          id: 'ambiguous-no-leaves',
          senders: [
            { id: 'sender-owner', identityPublicKey: bytes(OWNER) },
            { id: 'sender-member', identityPublicKey: bytes(MEMBER) },
          ],
          receivers: [
            { id: 'receiver-shop', identityPublicKey: bytes(SHOP), amountSats: 1, status: 5 },
          ],
          leaves: [],
        }),
        transfer({
          id: 'self-counterparty',
          senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
          receivers: [
            { id: 'receiver-owner', identityPublicKey: bytes(OWNER), amountSats: 1, status: 6 },
          ],
          leaves: [{ senderId: 'sender-owner', receiverId: 'receiver-owner', value: 1 }],
        }),
        transfer({ id: 'bad-counterparty', receiverIdentityPublicKey: Uint8Array.of(1) }),
        transfer({ id: '' }),
        transfer({ id: 'fractional', totalValue: 1.5 }),
        transfer({ id: 'negative', totalValue: -1 }),
      ],
      offset: -1,
      rawCount: 16,
    }));
    const transferStore: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: new Date('2026-11-12T12:00:00.000Z'),
        oldestPendingCreatedAt: new Date('2026-11-12T10:00:00.000Z'),
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      }),
      upsertTransfer: async (record) => {
        stored.push(record);
        return {
          inserted: record.transferId.endsWith('insert'),
          updated: record.transferId.endsWith('update'),
          shopPaymentBecameCompleted:
            record.transferId === 'incoming' || record.transferId === 'old-shop',
        };
      },
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const recordBalance = vi.fn(async () => undefined);
    const failed = await runWalletTransferTick({
      viewer: {
        transfers: viewerTransfers,
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: transferStore,
      balances: { recordBalance },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
    expect(failed.size).toBe(0);
    expect(viewerTransfers).toHaveBeenCalledWith(
      expect.objectContaining({ createdAfter: new Date('2026-11-12T09:59:59.999Z') }),
    );
    expect(new Set(stored.map((record) => record.type))).toEqual(
      new Set([
        'preimage_swap',
        'cooperative_exit',
        'transfer',
        'utxo_swap',
        'primary_swap_v3',
        'counter_swap_v3',
        'swap',
        'counter_swap',
        'unrecognized',
      ]),
    );
    expect(new Set(stored.map((record) => record.status))).toEqual(
      new Set(['pending', 'completed', 'cancelled', 'expired', 'returned']),
    );
    expect(
      stored.find((record) => record.transferId === 'preimage-insert')?.sparkInvoice,
    ).toBeNull();
    expect(stored.find((record) => record.transferId === 'incoming')).toMatchObject({
      direction: 'in',
      counterpartyPubkey: SHOP,
      transferCreatedAt: null,
      transferUpdatedAt: null,
    });
    expect(stored.find((record) => record.transferId === 'multi-party')).toMatchObject({
      direction: 'out',
      status: 'pending',
      amountSats: 34,
      counterpartyPubkey: SHOP,
    });
    expect(stored.find((record) => record.transferId === 'multi-out-no-leaves')).toBeUndefined();
    expect(stored.find((record) => record.transferId === 'multi-incoming')).toMatchObject({
      direction: 'in',
      status: 'completed',
      amountSats: 21,
      counterpartyPubkey: SHOP,
    });
    expect(stored.find((record) => record.transferId === 'multi-returned')).toMatchObject({
      direction: 'in',
      status: 'cancelled',
      amountSats: 1,
      counterpartyPubkey: SHOP,
    });
    expect(stored.find((record) => record.transferId === 'multi-pending')).toMatchObject({
      direction: 'in',
      status: 'pending',
      amountSats: 2,
    });
    expect(stored.find((record) => record.transferId === 'multi-out-cancelled')?.status).toBe(
      'cancelled',
    );
    expect(stored.find((record) => record.transferId === 'multi-out-expired')?.status).toBe(
      'expired',
    );
    expect(stored.find((record) => record.transferId === 'multi-out-returned')?.status).toBe(
      'returned',
    );
    expect(stored.find((record) => record.transferId === 'self-counterparty')).toMatchObject({
      status: 'completed',
      counterpartyPubkey: OWNER,
      counterpartyPubkeys: [OWNER],
    });
    expect(stored).toHaveLength(19);
    expect(recordBalance).toHaveBeenCalledOnce();
  });

  it('forces full scans and skips catch-up for missing or ineligible accounts', async () => {
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'missing', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
        { accountId: 'ineligible', sparkPubkey: OWNER, sparkAddress: 'spark1second' },
      ],
      syncState: async (accountId) =>
        accountId === 'missing'
          ? {
              newestCreatedAt: new Date(NOW),
              oldestPendingCreatedAt: null,
              pendingWithoutCreatedAt: true,
              lastFullSyncAt: new Date(NOW),
            }
          : {
              newestCreatedAt: new Date(NOW),
              oldestPendingCreatedAt: null,
              pendingWithoutCreatedAt: false,
              lastFullSyncAt: new Date('2026-11-11T12:00:00.000Z'),
            },
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: true,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const transfers = vi.fn(async () => ({ transfers: [transfer()], offset: -1, rawCount: 1 }));
    await runWalletTransferTick({
      viewer: { transfers, tokenTransactions: noTokenTransactions, balance: async () => 0 },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async (accountId) =>
          accountId === 'ineligible'
            ? ({ id: 'ineligible', role: 'verified' } as Account)
            : undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
    expect(transfers).toHaveBeenCalledWith(
      expect.not.objectContaining({ createdAfter: expect.anything() }),
    );
  });

  it('tells onTransfer of every stored or changed transfer and of no other', async () => {
    const outcomes = [
      { inserted: true, updated: false, shopPaymentBecameCompleted: false },
      { inserted: false, updated: true, shopPaymentBecameCompleted: false },
      { inserted: false, updated: false, shopPaymentBecameCompleted: false },
    ];
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: new Date(NOW),
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      }),
      upsertTransfer: async () => outcomes.shift()!,
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const told: string[] = [];
    await runWalletTransferTick({
      viewer: {
        transfers: async () => ({
          transfers: ['new', 'changed', 'same'].map((id) => transfer({ id })),
          offset: -1,
          rawCount: 3,
        }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      onTransfer: (_accountId, id) => told.push(id),
      now: () => NOW,
    });
    expect(told).toEqual(['new', 'changed']);
  });

  it('fails a wallet when the transfer offset repeats', async () => {
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: new Date(NOW),
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const failed = await runWalletTransferTick({
      viewer: {
        transfers: async () => ({ transfers: [], offset: 0, rawCount: 100 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
    expect(failed.get(`account\u0000${OWNER}`)).toBe(true);
  });

  it('fails token paging on a missing or repeated next cursor', async () => {
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: null,
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const base = {
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    };
    const missing = await runWalletTransferTick({
      ...base,
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: async () => ({
          transactions: [],
          hasNextPage: true,
          nextCursor: null,
          rawCount: 100,
        }),
        balance: async () => 0,
      },
    });
    expect(missing.get(`account\u0000${OWNER}`)).toBe(true);

    const repeated = await runWalletTransferTick({
      ...base,
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: async () => ({
          transactions: [],
          hasNextPage: true,
          nextCursor: 'same',
          rawCount: 100,
        }),
        balance: async () => 0,
      },
    });
    expect(repeated.get(`account\u0000${OWNER}`)).toBe(true);
  });

  it('turns SDK timeouts and non-Error failures into per-wallet failures', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: null,
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const pending = runWalletTransferTick({
      viewer: {
        transfers: () =>
          new Promise<{ transfers: SparkViewerTransfer[]; offset: number; rawCount: number }>(
            () => undefined,
          ),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await pending).get(`account\u0000${OWNER}`)).toBe(true);

    store.syncState = async () => Promise.reject('no details');
    await runWalletTransferTick({
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain('unknown');
  });
});

describe('startWalletTransferWorker', () => {
  it('can stop while its immediate pass is still running', async () => {
    vi.useFakeTimers();
    let release = (): void => undefined;
    const listWallets = vi.fn(
      () =>
        new Promise<[]>((resolve) => {
          release = () => resolve([]);
        }),
    );
    const store: WalletTransferStore = {
      listWallets,
      syncState: vi.fn(async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: null,
      })),
      upsertTransfer: vi.fn(async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      })),
      upsertTokenTransaction: vi.fn(noTokenWrite),
      markFullSync: vi.fn(noFullSyncWrite),
      shopPaymentSats: vi.fn(async () => 0),
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: vi.fn(async () => false),
    };
    const handle = startWalletTransferWorker({
      viewer: {
        transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
        tokenTransactions: noTokenTransactions,
        balance: async () => 0,
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
    handle.stop();
    const callsAfterStop = Object.values(store).map((value) =>
      vi.isMockFunction(value) ? value.mock.calls.length : null,
    );
    release();
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(
      Object.values(store).map((value) =>
        vi.isMockFunction(value) ? value.mock.calls.length : null,
      ),
    ).toEqual(callsAfterStop);
    expect(listWallets).toHaveBeenCalledOnce();
  });

  it('starts immediately and stops its later self-schedule', async () => {
    vi.useFakeTimers();
    const listWallets = vi.fn(async () => []);
    const handle = startWalletTransferWorker(
      {
        viewer: {
          transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
          tokenTransactions: noTokenTransactions,
          balance: async () => 0,
        },
        transfers: {
          listWallets,
          syncState: async () => ({
            newestCreatedAt: null,
            oldestPendingCreatedAt: null,
            pendingWithoutCreatedAt: false,
            lastFullSyncAt: null,
          }),
          upsertTransfer: async () => ({
            inserted: false,
            updated: false,
            shopPaymentBecameCompleted: false,
          }),
          upsertTokenTransaction: noTokenWrite,
          markFullSync: noFullSyncWrite,
          shopPaymentSats: async () => 0,
          shopPaymentPendingSats: async () => 0,
          hasShopPayment: async () => false,
        },
        balances: { recordBalance: async () => undefined },
        auth: {
          getAccount: async () => undefined,
          hasRecoveryShareForVerifiedWallet: async () => false,
        },
        funding: { getByAccountId: async () => undefined },
        ping: {
          messageStore: {
            latestLiveTopLevelMediaId: async () => null,
            getById: async () => undefined,
          },
          authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
        },
        now: () => NOW,
      },
      100,
    );
    await vi.runAllTicks();
    expect(listWallets).toHaveBeenCalledOnce();
    vi.spyOn(globalThis, 'clearTimeout').mockImplementationOnce(() => undefined);
    handle.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(listWallets).toHaveBeenCalledOnce();
  });

  it('backs off a failed wallet and recovers it on a later pass', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const listWallets = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('catalog down');
      if (calls === 2) return Promise.reject('catalog still down');
      return [];
    });
    const handle = startWalletTransferWorker(
      {
        viewer: {
          transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
          tokenTransactions: noTokenTransactions,
          balance: async () => 0,
        },
        transfers: {
          listWallets,
          syncState: async () => ({
            newestCreatedAt: null,
            oldestPendingCreatedAt: null,
            pendingWithoutCreatedAt: false,
            lastFullSyncAt: null,
          }),
          upsertTransfer: async () => ({
            inserted: false,
            updated: false,
            shopPaymentBecameCompleted: false,
          }),
          upsertTokenTransaction: noTokenWrite,
          markFullSync: noFullSyncWrite,
          shopPaymentSats: async () => 0,
          shopPaymentPendingSats: async () => 0,
          hasShopPayment: async () => false,
        },
        balances: { recordBalance: async () => undefined },
        auth: {
          getAccount: async () => undefined,
          hasRecoveryShareForVerifiedWallet: async () => false,
        },
        funding: { getByAccountId: async () => undefined },
        ping: {
          messageStore: {
            latestLiveTopLevelMediaId: async () => null,
            getById: async () => undefined,
          },
          authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
        },
        now: () => NOW,
      },
      100,
    );
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(100);
    expect(listWallets).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(listWallets).toHaveBeenCalledTimes(3);
    handle.stop();
  });

  it('retains per-wallet backoff skips and clears attempts after recovery', async () => {
    vi.useFakeTimers();
    let now = NOW;
    let syncCalls = 0;
    const handle = startWalletTransferWorker(
      {
        viewer: {
          transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
          tokenTransactions: noTokenTransactions,
          balance: async () => 0,
        },
        transfers: {
          listWallets: async () => [
            { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
          ],
          syncState: async () => {
            syncCalls += 1;
            if (syncCalls === 1) throw new Error('temporary');
            return {
              newestCreatedAt: null,
              oldestPendingCreatedAt: null,
              pendingWithoutCreatedAt: false,
              lastFullSyncAt: null,
            };
          },
          upsertTransfer: async () => ({
            inserted: false,
            updated: false,
            shopPaymentBecameCompleted: false,
          }),
          upsertTokenTransaction: noTokenWrite,
          markFullSync: noFullSyncWrite,
          shopPaymentSats: async () => 0,
          shopPaymentPendingSats: async () => 0,
          hasShopPayment: async () => false,
        },
        balances: { recordBalance: async () => undefined },
        auth: {
          getAccount: async () => undefined,
          hasRecoveryShareForVerifiedWallet: async () => false,
        },
        funding: { getByAccountId: async () => undefined },
        ping: {
          messageStore: {
            latestLiveTopLevelMediaId: async () => null,
            getById: async () => undefined,
          },
          authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
        },
        now: () => now,
      },
      100,
    );
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(0);
    now += 100;
    await vi.advanceTimersByTimeAsync(100);
    expect(syncCalls).toBe(1);
    now += 100;
    await vi.advanceTimersByTimeAsync(100);
    expect(syncCalls).toBe(2);
    handle.stop();
  });

  it('caps repeated per-wallet backoff after six failures', async () => {
    vi.useFakeTimers();
    let now = NOW;
    let syncCalls = 0;
    const handle = startWalletTransferWorker(
      {
        viewer: {
          transfers: async () => ({ transfers: [], offset: -1, rawCount: 0 }),
          tokenTransactions: noTokenTransactions,
          balance: async () => 0,
        },
        transfers: {
          listWallets: async () => [
            { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
          ],
          syncState: async () => {
            syncCalls += 1;
            throw new Error('still down');
          },
          upsertTransfer: async () => ({
            inserted: false,
            updated: false,
            shopPaymentBecameCompleted: false,
          }),
          upsertTokenTransaction: noTokenWrite,
          markFullSync: noFullSyncWrite,
          shopPaymentSats: async () => 0,
          shopPaymentPendingSats: async () => 0,
          hasShopPayment: async () => false,
        },
        balances: { recordBalance: async () => undefined },
        auth: {
          getAccount: async () => undefined,
          hasRecoveryShareForVerifiedWallet: async () => false,
        },
        funding: { getByAccountId: async () => undefined },
        ping: {
          messageStore: {
            latestLiveTopLevelMediaId: async () => null,
            getById: async () => undefined,
          },
          authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
        },
        now: () => now,
      },
      1_000_000,
    );
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(0);
    for (let attempt = 1; attempt < 7; attempt += 1) {
      now += 60 * 60_000 + 1;
      await vi.advanceTimersByTimeAsync(1_000_000);
    }
    expect(syncCalls).toBe(7);
    handle.stop();
  });
});

describe('wallet transfer worker edge decisions', () => {
  async function runWithTransfers(
    transfers: Parameters<typeof runWalletTransferTick>[0]['viewer']['transfers'],
    syncState: Awaited<ReturnType<WalletTransferStore['syncState']>> = {
      newestCreatedAt: new Date(NOW),
      oldestPendingCreatedAt: null,
      pendingWithoutCreatedAt: false,
      lastFullSyncAt: new Date(NOW),
    },
    tokenTransactions: Parameters<
      typeof runWalletTransferTick
    >[0]['viewer']['tokenTransactions'] = noTokenTransactions,
  ): Promise<{ failed: Map<string, boolean>; stored: WalletTransferRecord[] }> {
    const stored: WalletTransferRecord[] = [];
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1address' },
      ],
      syncState: async () => syncState,
      upsertTransfer: async (row) => {
        stored.push(row);
        return {
          inserted: false,
          updated: false,
          shopPaymentBecameCompleted: false,
        };
      },
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    const failed = await runWalletTransferTick({
      viewer: { transfers, tokenTransactions, balance: async () => 0 },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
    return { failed, stored };
  }

  it('derives every incremental cursor through the public worker', async () => {
    const createdAfter: Array<Date | undefined> = [];
    const transfers: Parameters<typeof runWalletTransferTick>[0]['viewer']['transfers'] = async (
      input,
    ) => {
      createdAfter.push(input.createdAfter);
      return { transfers: [], offset: -1, rawCount: 0 };
    };
    const states: Array<Awaited<ReturnType<WalletTransferStore['syncState']>>> = [
      {
        newestCreatedAt: new Date('2025-03-04T05:06:07.000Z'),
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: true,
        lastFullSyncAt: new Date(NOW),
      },
      {
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      },
      {
        newestCreatedAt: null,
        oldestPendingCreatedAt: new Date('2025-03-04T05:06:07.000Z'),
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      },
      {
        newestCreatedAt: new Date('2025-03-05T05:06:07.000Z'),
        oldestPendingCreatedAt: new Date('2025-03-04T05:06:07.000Z'),
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      },
      {
        newestCreatedAt: new Date('2025-03-05T05:06:07.000Z'),
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      },
    ];

    for (const state of states) {
      const { failed } = await runWithTransfers(transfers, state);
      expect(failed.size).toBe(0);
    }

    expect(createdAfter).toEqual([
      undefined,
      undefined,
      new Date('2025-03-04T05:06:06.999Z'),
      new Date('2025-03-04T05:06:06.999Z'),
      new Date('2025-03-05T04:06:07.000Z'),
    ]);
  });

  it('reads tokens every tick and stops an incremental pass after the overlap boundary', async () => {
    const tokenTransactions = vi.fn(async () => ({
      transactions: [
        {
          hash: '11'.repeat(32),
          tokenIdentifier: '22'.repeat(32),
          direction: 'in' as const,
          amount: '1',
          counterpartyPubkeys: [],
          inputCount: 0,
          resolvedInputCount: 0,
          sparkInvoices: ['spark1token'],
          type: 'mint' as const,
          status: 2,
          createdTime: new Date('2026-11-12T10:00:00.000Z'),
          expiryTime: undefined,
        },
      ],
      hasNextPage: true,
      nextCursor: 'older',
      rawCount: 100,
    }));
    const { failed } = await runWithTransfers(
      async () => ({ transfers: [], offset: -1, rawCount: 0 }),
      {
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        newestTokenCreatedAt: new Date(NOW),
        oldestPendingTokenCreatedAt: null,
        pendingTokenWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      },
      tokenTransactions,
    );

    expect(failed.size).toBe(0);
    expect(tokenTransactions).toHaveBeenCalledOnce();
  });

  it('maps counterparties through public wallet synchronization', async () => {
    const rows = [
      transfer({
        id: 'outbound-leaves',
        senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
        receivers: [
          { id: 'wallet', identityPublicKey: bytes(OWNER), amountSats: 1, status: 5 },
          { id: 'z', identityPublicKey: bytes(SHOP), amountSats: 1, status: 5 },
          { id: 'a', identityPublicKey: bytes(MEMBER), amountSats: 1, status: 5 },
        ],
        leaves: [
          { senderId: 'sender-owner', receiverId: 'missing', value: 1 },
          { senderId: 'sender-owner', receiverId: 'z', value: 1 },
          { senderId: 'sender-owner', receiverId: 'a', value: 1 },
          { senderId: 'sender-owner', receiverId: 'wallet', value: 1 },
        ],
      }),
      transfer({
        id: 'outbound-fallback',
        senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
        receivers: [
          { id: 'wallet', identityPublicKey: bytes(OWNER), amountSats: 1, status: 5 },
          { id: 'z', identityPublicKey: bytes(SHOP), amountSats: 1, status: 5 },
          { id: 'a', identityPublicKey: bytes(MEMBER), amountSats: 1, status: 5 },
        ],
      }),
      transfer({
        id: 'outbound-without-counterparty',
        senders: [{ id: 'sender-owner', identityPublicKey: bytes(OWNER) }],
        receivers: [{ id: 'wallet', identityPublicKey: bytes(OWNER), amountSats: 1, status: 5 }],
        leaves: [{ senderId: 'sender-owner', receiverId: 'missing', value: 1 }],
      }),
      transfer({
        id: 'empty-edge-ids',
        senders: [{ id: '', identityPublicKey: bytes(OWNER) }],
        receivers: [{ id: '', identityPublicKey: bytes(SHOP), amountSats: 999, status: 6 }],
        leaves: [{ senderId: '', receiverId: '', value: 999 }],
      }),
      transfer({
        id: 'inbound-leaves',
        senders: [{ id: 'z', identityPublicKey: bytes(SHOP) }],
        receivers: [
          { id: 'receiver-owner', identityPublicKey: bytes(OWNER), amountSats: 2, status: 6 },
        ],
        leaves: [
          { senderId: 'missing', receiverId: 'receiver-owner', value: 1 },
          { senderId: 'z', receiverId: 'receiver-owner', value: 1 },
        ],
      }),
      transfer({
        id: 'inbound-fallback',
        senders: [
          { id: 'z', identityPublicKey: bytes(SHOP) },
          { id: 'a', identityPublicKey: bytes(MEMBER) },
        ],
        receivers: [
          { id: 'receiver-owner', identityPublicKey: bytes(OWNER), amountSats: 2, status: 6 },
        ],
      }),
      transfer({
        id: 'inbound-without-counterparty',
        senders: [{ id: 'z', identityPublicKey: Uint8Array.of(1) }],
        receivers: [
          { id: 'receiver-owner', identityPublicKey: bytes(OWNER), amountSats: 1, status: 6 },
        ],
        leaves: [{ senderId: 'missing', receiverId: 'receiver-owner', value: 1 }],
      }),
      transfer({
        id: 'inbound-invalid-amount',
        senders: [{ id: 'z', identityPublicKey: bytes(SHOP) }],
        receivers: [
          { id: 'receiver-owner', identityPublicKey: bytes(OWNER), amountSats: -1, status: 6 },
        ],
        leaves: [{ senderId: 'z', receiverId: 'receiver-owner', value: 1 }],
      }),
    ];
    const { failed, stored } = await runWithTransfers(async () => ({
      transfers: rows,
      offset: -1,
      rawCount: rows.length,
    }));

    expect(failed.size).toBe(0);
    expect(
      stored.map(({ transferId, counterpartyPubkey, counterpartyPubkeys }) => ({
        transferId,
        counterpartyPubkey,
        counterpartyPubkeys,
      })),
    ).toEqual([
      {
        transferId: 'outbound-leaves',
        counterpartyPubkey: MEMBER,
        counterpartyPubkeys: [MEMBER, SHOP],
      },
      {
        transferId: 'inbound-leaves',
        counterpartyPubkey: SHOP,
        counterpartyPubkeys: [SHOP],
      },
      {
        transferId: 'inbound-invalid-amount',
        counterpartyPubkey: SHOP,
        counterpartyPubkeys: [SHOP],
      },
    ]);
  });

  it('sums leaves on every own non-empty receiver edge and ignores amountSats', async () => {
    const { failed, stored } = await runWithTransfers(async () => ({
      transfers: [
        transfer({
          id: 'incoming-sum',
          senders: [{ id: 'sender-shop', identityPublicKey: bytes(SHOP) }],
          receivers: [
            {
              id: 'receiver-owner-1',
              identityPublicKey: bytes(OWNER),
              amountSats: 800,
              status: 6,
            },
            {
              id: 'receiver-owner-2',
              identityPublicKey: bytes(OWNER),
              amountSats: 1_300,
              status: 6,
            },
          ],
          leaves: [
            { senderId: 'sender-shop', receiverId: 'receiver-owner-1', value: 8 },
            { senderId: 'sender-shop', receiverId: 'receiver-owner-2', value: 13 },
          ],
        }),
      ],
      offset: -1,
      rawCount: 1,
    }));

    expect(failed.size).toBe(0);
    expect(stored).toEqual([
      expect.objectContaining({ transferId: 'incoming-sum', amountSats: 21 }),
    ]);
  });

  it('uses the returned rows when a fake viewer omits its raw count', async () => {
    let calls = 0;
    const { failed } = await runWithTransfers(async () => {
      calls += 1;
      return calls === 1
        ? { transfers: [], offset: 100, rawCount: 100 }
        : ({ transfers: [], offset: 2 } as never);
    });

    expect(failed.size).toBe(0);
    expect(calls).toBe(2);
  });
});

describe('startWalletTransferWorker readNow', () => {
  const KEYS = ['2', '3', '4', '5', '6'].map((digit) => `02${digit.repeat(64)}`);

  function harness(
    options: {
      failList?: unknown;
      failAddress?: string;
      failBalance?: boolean;
      onTransfer?: (accountId: string, transferId: string, isPass: boolean) => void;
      onTokenRead?: () => void;
    } = {},
  ) {
    vi.useFakeTimers();
    const gates = new Map<string, Array<() => void>>();
    const reads: string[] = [];
    let listCalls = 0;
    let tickDone = false;
    const wallets = [OWNER, ...KEYS].map((key, index) => ({
      accountId: `account-${index}`,
      sparkPubkey: key,
      sparkAddress: `spark1${key.slice(2, 8)}`,
    }));
    const store: WalletTransferStore = {
      listWallets: vi.fn(async () => {
        listCalls += 1;
        if (!tickDone) {
          tickDone = true;
          return [];
        }
        if (options.failList !== undefined) throw options.failList;
        return wallets;
      }),
      syncState: vi.fn(async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: null,
      })),
      upsertTransfer: vi.fn(async () => ({
        inserted: true,
        updated: false,
        shopPaymentBecameCompleted: false,
      })),
      upsertTokenTransaction: vi.fn(noTokenWrite),
      markFullSync: vi.fn(noFullSyncWrite),
      shopPaymentSats: vi.fn(async () => 0),
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: vi.fn(async () => false),
    };
    const handle = startWalletTransferWorker({
      viewer: {
        transfers: async ({ sparkAddress }) => {
          reads.push(sparkAddress);
          await new Promise<void>((resolve) => {
            gates.set(sparkAddress, [...(gates.get(sparkAddress) ?? []), resolve]);
          });
          if (sparkAddress === options.failAddress) throw new Error('viewer failed');
          return {
            transfers: [transfer({ receiverIdentityPublicKey: bytes(OWNER) })],
            offset: -1,
            rawCount: 1,
          };
        },
        tokenTransactions: async () => {
          options.onTokenRead?.();
          return noTokenTransactions();
        },
        balance: async () => {
          if (options.failBalance === true) throw new Error('balance failed');
          return 0;
        },
      },
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
      ...(options.onTransfer === undefined ? {} : { onTransfer: options.onTransfer }),
    });
    const release = async (address: string): Promise<void> => {
      const waiting = gates.get(address) ?? [];
      gates.set(address, []);
      for (const resolve of waiting) resolve();
      await vi.advanceTimersByTimeAsync(0);
    };
    return { handle, reads, release, listCalls: () => listCalls, address: wallets };
  }

  it('reads one wallet now, at most once in flight plus one queued read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { handle, reads, release, address } = harness();
    await vi.advanceTimersByTimeAsync(0);
    const owner = address[0]!.sparkAddress;
    handle.readNow(OWNER.toUpperCase().replace(/^0/, '0'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([owner]);
    handle.readNow(OWNER);
    handle.readNow(OWNER);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([owner]);
    await release(owner);
    expect(reads).toEqual([owner, owner]);
    await release(owner);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([owner, owner]);
    const events = warn.mock.calls.map((call) => String(call[0]));
    expect(events.some((line) => line.includes('"wallet_transfer.synced"'))).toBe(true);
    expect(events.join('\n')).not.toContain(OWNER);
    handle.stop();
    warn.mockRestore();
  });

  it('runs at most four extra reads at once and drops bad keys, unknown keys, and reads after stop', async () => {
    const { handle, reads, release, address, listCalls } = harness();
    await vi.advanceTimersByTimeAsync(0);
    handle.readNow('not-a-key');
    await vi.advanceTimersByTimeAsync(0);
    expect(listCalls()).toBe(1);
    for (const key of KEYS) handle.readNow(key);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual(address.slice(1, 5).map((wallet) => wallet.sparkAddress));
    for (const wallet of address.slice(1, 5)) await release(wallet.sparkAddress);
    handle.readNow(`03${'9'.repeat(64)}`);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveLength(4);
    handle.stop();
    handle.readNow(OWNER);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveLength(4);
  });

  it('logs a failed wallet list or a failed read with the account id only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const failList of [new Error('list failed'), 'list failed']) {
      const listing = harness({ failList });
      await vi.advanceTimersByTimeAsync(0);
      listing.handle.readNow(OWNER);
      await vi.advanceTimersByTimeAsync(0);
      listing.handle.stop();
    }
    const reading = harness({ failAddress: `spark1${OWNER.slice(2, 8)}` });
    await vi.advanceTimersByTimeAsync(0);
    reading.handle.readNow(OWNER);
    await vi.advanceTimersByTimeAsync(0);
    await reading.release(`spark1${OWNER.slice(2, 8)}`);
    reading.handle.stop();
    const events = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'wallet_transfer.failed',
        accountId: 'all',
        reason: 'Error',
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'wallet_transfer.failed',
        accountId: 'all',
        reason: 'unknown',
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'wallet_transfer.failed',
        accountId: 'account-0',
        reason: 'Error',
      }),
    );
    expect(JSON.stringify(events)).not.toContain(OWNER);
    warn.mockRestore();
  });

  it('answers a comparison from a read that started after the call', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { handle, reads, release, address } = harness();
    await vi.advanceTimersByTimeAsync(0);
    const owner = address[0]!.sparkAddress;
    const done: string[] = [];
    void handle.compareNow(OWNER.toUpperCase()).then((ok) => done.push(`first ${ok}`));
    void handle.compareNow(OWNER).then((ok) => done.push(`second ${ok}`));
    void handle.compareNow(OWNER).then((ok) => done.push(`third ${ok}`));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([owner]);
    await release(owner);
    expect(done).toEqual(['first true']);
    expect(reads).toEqual([owner, owner]);
    await release(owner);
    expect(done).toEqual(['first true', 'second true', 'third true']);
    expect(reads).toHaveLength(2);
    void handle.compareNow(OWNER).then((ok) => done.push(`fourth ${ok}`));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveLength(3);
    await release(owner);
    expect(done).toHaveLength(4);
    handle.stop();
    vi.restoreAllMocks();
  });

  it('answers false for a failed read, an unknown wallet, a failed list, and after stop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const owner = `spark1${OWNER.slice(2, 8)}`;
    const failing = harness({ failAddress: owner });
    await vi.advanceTimersByTimeAsync(0);
    const failed = failing.handle.compareNow(OWNER);
    await vi.advanceTimersByTimeAsync(0);
    await failing.release(owner);
    await expect(failed).resolves.toBe(false);
    await expect(failing.handle.compareNow(`03${'9'.repeat(64)}`)).resolves.toBe(false);
    failing.handle.stop();
    await expect(failing.handle.compareNow(OWNER)).resolves.toBe(false);
    const listing = harness({ failList: new Error('list failed') });
    await vi.advanceTimersByTimeAsync(0);
    await expect(listing.handle.compareNow(OWNER)).resolves.toBe(false);
    listing.handle.stop();
    vi.restoreAllMocks();
  });

  it('tells which transfers a requested read stored, also when the read fails later', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const failBalance of [false, true]) {
      const onTransfer = vi.fn();
      const { handle, release } = harness({ onTransfer, failBalance });
      await vi.advanceTimersByTimeAsync(0);
      const compared = handle.compareNow(OWNER);
      await vi.advanceTimersByTimeAsync(0);
      await release(`spark1${OWNER.slice(2, 8)}`);
      await expect(compared).resolves.toBe(!failBalance);
      expect(onTransfer.mock.calls).toEqual([['account-0', transfer().id, false]]);
      handle.stop();
    }
    vi.restoreAllMocks();
  });

  it('tells of a stored transfer before the read goes on', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const steps: string[] = [];
    const { handle, release } = harness({
      onTransfer: (_accountId, transferId) => steps.push(transferId),
      onTokenRead: () => steps.push('tokens'),
    });
    await vi.advanceTimersByTimeAsync(0);
    const compared = handle.compareNow(OWNER);
    await vi.advanceTimersByTimeAsync(0);
    await release(`spark1${OWNER.slice(2, 8)}`);
    await expect(compared).resolves.toBe(true);
    expect(steps).toEqual([transfer().id, 'tokens']);
    handle.stop();
    vi.restoreAllMocks();
  });

  it('tells which transfers the periodic pass stored', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const onTransfer = vi.fn();
    const { handle, release } = harness({ onTransfer });
    await vi.advanceTimersByTimeAsync(60_000);
    await release(`spark1${OWNER.slice(2, 8)}`);
    expect(onTransfer.mock.calls).toEqual([['account-0', transfer().id, true]]);
    handle.stop();
    vi.restoreAllMocks();
  });
});

describe('previous wallets', () => {
  /** A viewer that records `<name>.<method>:<address>` for every read. */
  function namedViewer(name: string, calls: string[]): SparkViewer {
    return {
      transfers: async ({ sparkAddress }) => {
        calls.push(`${name}.transfers:${sparkAddress}`);
        return { transfers: [], offset: -1, rawCount: 0 };
      },
      tokenTransactions: async ({ sparkAddress }) => {
        calls.push(`${name}.tokens:${sparkAddress}`);
        return noTokenTransactions();
      },
      balance: async (sparkAddress) => {
        calls.push(`${name}.balance:${sparkAddress}`);
        return 0;
      },
    };
  }

  async function tick(
    previousWalletViewer: SparkViewer | PreviousWalletReader | undefined,
    calls: string[],
  ): Promise<Map<string, boolean>> {
    const store: WalletTransferStore = {
      listWallets: async () => [
        { accountId: 'account', sparkPubkey: OWNER, sparkAddress: 'spark1current' },
        { accountId: 'account', sparkPubkey: SHOP, sparkAddress: 'spark1previous', previous: true },
        { accountId: 'other', sparkPubkey: MEMBER, sparkAddress: 'spark1plain', previous: false },
      ],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: new Date(NOW),
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: noFullSyncWrite,
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    return runWalletTransferTick({
      viewer: namedViewer('current', calls),
      previousWalletViewer,
      transfers: store,
      balances: { recordBalance: async () => undefined },
      auth: {
        getAccount: async () => undefined,
        hasRecoveryShareForVerifiedWallet: async () => false,
      },
      funding: { getByAccountId: async () => undefined },
      ping: {
        messageStore: {
          latestLiveTopLevelMediaId: async () => null,
          getById: async () => undefined,
        },
        authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
      },
      now: () => NOW,
    });
  }

  it('reads only a previous wallet through the previous-wallet viewer', async () => {
    const calls: string[] = [];
    expect((await tick(namedViewer('previous', calls), calls)).size).toBe(0);
    const methods = ['transfers', 'tokens', 'balance'];
    for (const method of methods) {
      expect(calls).toContain(`current.${method}:spark1current`);
      expect(calls).toContain(`current.${method}:spark1plain`);
      expect(calls).toContain(`previous.${method}:spark1previous`);
    }
    expect(calls.filter((call) => call.startsWith('previous.'))).toHaveLength(3);
    expect(calls.some((call) => call.startsWith('current.') && call.endsWith('previous'))).toBe(
      false,
    );
  });

  it('reads a previous wallet with the current viewer when no previous-wallet viewer is given', async () => {
    const calls: string[] = [];
    await tick(undefined, calls);
    expect(calls).toContain('current.balance:spark1previous');
  });

  /**
   * A viewer that behaves like the Spark SDK: an ungranted wallet reads a
   * balance of 0 and empty pages, without an error.
   */
  function sdkLikeViewer(data: {
    balance: number;
    transfers: number;
    tokens: number;
  }): SparkViewer {
    return {
      transfers: async () => ({
        transfers: [],
        offset: -1,
        rawCount: data.transfers,
      }),
      tokenTransactions: async () => ({ ...(await noTokenTransactions()), rawCount: data.tokens }),
      balance: async () => data.balance,
    };
  }

  const EMPTY = { balance: 0, transfers: 0, tokens: 0 };

  /** A reader double that records its calls and returns `choice`. */
  function fakeReader(
    choice: () => Promise<SparkViewer | null>,
    hasRetiredViewers = true,
    newestRetiredAt?: Date,
  ): PreviousWalletReader & { targets: PreviousWalletTarget[]; forgotten: string[] } {
    const targets: PreviousWalletTarget[] = [];
    const forgotten: string[] = [];
    return {
      hasRetiredViewers,
      ...(newestRetiredAt === undefined ? {} : { newestRetiredAt }),
      targets,
      forgotten,
      viewerFor: async (wallet) => {
        targets.push(wallet);
        return choice();
      },
      forget: (sparkAddress) => {
        forgotten.push(sparkAddress);
      },
    };
  }

  const PREVIOUS_WALLET = {
    accountId: 'account',
    sparkPubkey: SHOP,
    sparkAddress: 'spark1previous',
    previous: true,
    replacedAt: new Date('2026-10-15T00:00:00.000Z'),
  };

  const CURRENT_WALLET = {
    accountId: 'account',
    sparkPubkey: OWNER,
    sparkAddress: 'spark1current',
  };

  /** One pass over a single wallet (default: a previous one); returns the writes and the log. */
  async function previousPass(
    reader: PreviousWalletReader,
    fullScan: boolean,
    wallet: Awaited<ReturnType<WalletTransferStore['listWallets']>>[number] = PREVIOUS_WALLET,
    viewer: SparkViewer = sdkLikeViewer(EMPTY),
    onWalletRead: (accountId: string, walletPubkey: string, hasData: boolean) => void = () =>
      undefined,
  ): Promise<{
    failed: Map<string, boolean>;
    balances: number[];
    fullSyncs: number;
    events: Array<Record<string, unknown>>;
  }> {
    const balances: number[] = [];
    let fullSyncs = 0;
    const events: Array<Record<string, unknown>> = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      const text = String(line);
      if (text.startsWith('{')) events.push(JSON.parse(text) as Record<string, unknown>);
    });
    const store: WalletTransferStore = {
      listWallets: async () => [wallet],
      syncState: async () => ({
        newestCreatedAt: null,
        oldestPendingCreatedAt: null,
        pendingWithoutCreatedAt: false,
        lastFullSyncAt: fullScan ? null : new Date(NOW),
      }),
      upsertTransfer: async () => ({
        inserted: false,
        updated: false,
        shopPaymentBecameCompleted: false,
      }),
      upsertTokenTransaction: noTokenWrite,
      markFullSync: async () => {
        fullSyncs += 1;
      },
      shopPaymentSats: async () => 0,
      shopPaymentPendingSats: async () => 0,
      hasShopPayment: async () => false,
    };
    try {
      const failed = await runWalletTransferTick({
        viewer,
        previousWalletViewer: reader,
        transfers: store,
        balances: {
          recordBalance: async (row) => {
            balances.push(row.balanceSats);
          },
        },
        auth: {
          getAccount: async () => undefined,
          hasRecoveryShareForVerifiedWallet: async () => false,
        },
        funding: { getByAccountId: async () => undefined },
        ping: {
          messageStore: {
            latestLiveTopLevelMediaId: async () => null,
            getById: async () => undefined,
          },
          authStore: { hasRecoveryShareForVerifiedWallet: async () => false },
        },
        now: () => NOW,
        onWalletRead,
      });
      return { failed, balances, fullSyncs, events };
    } finally {
      warn.mockRestore();
    }
  }

  it('tells whether a read of a current wallet returned data, and nothing of a previous one', async () => {
    const plain = fakeReader(async () => null, false);
    const reads = async (
      reader: PreviousWalletReader,
      data: Parameters<typeof sdkLikeViewer>[0],
      wallet = CURRENT_WALLET,
    ): Promise<unknown[]> => {
      const onWalletRead = vi.fn();
      await previousPass(reader, false, wallet, sdkLikeViewer(data), onWalletRead);
      return onWalletRead.mock.calls;
    };
    for (const data of [
      { balance: 1, transfers: 0, tokens: 0 },
      { balance: 0, transfers: 1, tokens: 0 },
      { balance: 0, transfers: 0, tokens: 1 },
    ]) {
      expect(await reads(plain, data)).toEqual([['account', OWNER, true]]);
    }
    expect(await reads(plain, EMPTY)).toEqual([['account', OWNER, false]]);
    // No viewer in the chain returned data.
    const none = fakeReader(async () => null);
    expect(await reads(none, EMPTY)).toEqual([['account', OWNER, false]]);
    expect(await reads(none, EMPTY, PREVIOUS_WALLET)).toEqual([]);
    const one = fakeReader(async () => sdkLikeViewer({ balance: 1, transfers: 0, tokens: 0 }));
    expect(await reads(one, EMPTY, PREVIOUS_WALLET)).toEqual([]);
  });

  it('reads a previous wallet with the viewer the reader chose, passing its replacement time', async () => {
    const reader = fakeReader(async () => sdkLikeViewer({ balance: 0, transfers: 1, tokens: 0 }));
    const run = await previousPass(reader, true);
    expect(run.failed.size).toBe(0);
    expect(reader.targets).toEqual([
      {
        sparkAddress: 'spark1previous',
        walletPubkey: SHOP,
        replacedAt: new Date('2026-10-15T00:00:00.000Z'),
      },
    ]);
    // History was read, so the real balance of 0 is stored and the scan completes.
    expect(run.balances).toEqual([0]);
    expect(run.fullSyncs).toBe(1);
  });

  it('stores nothing when no viewer in the chain returned data and retired viewers exist', async () => {
    const reader = fakeReader(async () => null);
    const run = await previousPass(reader, true);
    expect([...run.failed.values()]).toEqual([true]);
    expect(run.balances).toEqual([]);
    expect(run.fullSyncs).toBe(0);
    expect(run.events).toContainEqual(
      expect.objectContaining({
        event: 'wallet_transfer.failed',
        accountId: 'account',
        reason: 'PreviousWalletUnreadable',
      }),
    );
    expect(JSON.stringify(run.events)).not.toContain(SHOP);
  });

  it('forgets a chosen viewer whose full scan returns nothing, and stores nothing', async () => {
    const reader = fakeReader(async () => sdkLikeViewer(EMPTY));
    const run = await previousPass(reader, true);
    expect([...run.failed.values()]).toEqual([true]);
    expect(reader.forgotten).toEqual(['spark1previous']);
    expect(run.balances).toEqual([]);
    expect(run.fullSyncs).toBe(0);
  });

  it('skips only the snapshot of an incremental read with nothing new and a balance of 0', async () => {
    const reader = fakeReader(async () => sdkLikeViewer(EMPTY));
    const run = await previousPass(reader, false);
    expect(run.failed.size).toBe(0);
    expect(reader.forgotten).toEqual([]);
    expect(run.balances).toEqual([]);
    expect(run.fullSyncs).toBe(0);
  });

  it('stores a balance above 0 and token-only history from the chosen viewer', async () => {
    const rich = await previousPass(
      fakeReader(async () => sdkLikeViewer({ balance: 21, transfers: 0, tokens: 0 })),
      false,
    );
    expect(rich.balances).toEqual([21]);
    const tokens = await previousPass(
      fakeReader(async () => sdkLikeViewer({ balance: 0, transfers: 0, tokens: 1 })),
      true,
    );
    expect(tokens.balances).toEqual([0]);
    expect(tokens.fullSyncs).toBe(1);
  });

  it('stores an empty read when the reader has no retired viewer', async () => {
    const run = await previousPass(
      fakeReader(async () => sdkLikeViewer(EMPTY), false),
      true,
    );
    expect(run.failed.size).toBe(0);
    expect(run.balances).toEqual([0]);
    expect(run.fullSyncs).toBe(1);
  });

  it('reads a current wallet through the reader while retired viewers exist and stores the retired viewer data', async () => {
    // The new viewer is not granted yet: 0 and empty pages, no error.
    const current = sdkLikeViewer(EMPTY);
    const retired = sdkLikeViewer({ balance: 42, transfers: 1, tokens: 0 });
    const reader = fakeReader(async () => retired);
    const run = await previousPass(reader, true, CURRENT_WALLET, current);
    expect(run.failed.size).toBe(0);
    expect(reader.targets).toEqual([
      { sparkAddress: 'spark1current', walletPubkey: OWNER, current: true },
    ]);
    // The retired viewer's balance is stored, never a 0 from the new viewer.
    expect(run.balances).toEqual([42]);
    expect(run.fullSyncs).toBe(1);
  });

  it('writes nothing for a current wallet no viewer has data for while retired viewers exist', async () => {
    const reader = fakeReader(async () => null);
    const run = await previousPass(reader, true, CURRENT_WALLET);
    expect([...run.failed.values()]).toEqual([true]);
    expect(run.balances).toEqual([]);
    expect(run.fullSyncs).toBe(0);
    expect(run.events).toContainEqual(
      expect.objectContaining({
        event: 'wallet_transfer.failed',
        accountId: 'account',
        reason: 'CurrentWalletUnreadable',
      }),
    );
    expect(JSON.stringify(run.events)).not.toContain(OWNER);
  });

  it('writes nothing when the chosen viewer of a current wallet returns nothing in a full scan', async () => {
    const reader = fakeReader(async () => sdkLikeViewer(EMPTY));
    const run = await previousPass(reader, true, CURRENT_WALLET);
    expect([...run.failed.values()]).toEqual([true]);
    expect(reader.forgotten).toEqual(['spark1current']);
    expect(run.balances).toEqual([]);
    expect(run.fullSyncs).toBe(0);
  });

  it('reads a current wallet with the current viewer alone when the reader has no retired viewer', async () => {
    const reader = fakeReader(
      async () => sdkLikeViewer({ balance: 7, transfers: 0, tokens: 0 }),
      false,
    );
    const run = await previousPass(reader, true, CURRENT_WALLET);
    expect(reader.targets).toEqual([]);
    // Unchanged behaviour: the empty read of the current viewer is stored.
    expect(run.failed.size).toBe(0);
    expect(run.balances).toEqual([0]);
    expect(run.fullSyncs).toBe(1);
  });

  const RETIRED_AT = new Date('2026-11-20T00:00:00.000Z');

  it('stores the 0 of an empty current wallet verified after the newest retirement once no viewer has data', async () => {
    // The wallet still goes through the reader; only after no viewer returned
    // data is the current viewer's "0, empty" stored as a real balance sync.
    const wallet = { ...CURRENT_WALLET, verifiedAt: new Date('2026-11-21T00:00:00.000Z') };
    for (const fullScan of [true, false]) {
      const reader = fakeReader(async () => null, true, RETIRED_AT);
      const run = await previousPass(reader, fullScan, wallet);
      expect(reader.targets).toHaveLength(1);
      expect(run.failed.size).toBe(0);
      expect(reader.forgotten).toEqual([]);
      expect(run.balances).toEqual([0]);
      expect(run.fullSyncs).toBe(fullScan ? 1 : 0);
      expect(run.events).not.toContainEqual(
        expect.objectContaining({ event: 'wallet_transfer.failed' }),
      );
    }
  });

  it('reads a current wallet verified after the newest retirement through the retired viewer that has its data', async () => {
    // Verified after the rotation but granted only to a retired viewer (for
    // example by an app version that still held the old viewer key).
    const retired = sdkLikeViewer({ balance: 42, transfers: 0, tokens: 0 });
    const reader = fakeReader(async () => retired, true, RETIRED_AT);
    const run = await previousPass(reader, true, {
      ...CURRENT_WALLET,
      verifiedAt: new Date('2026-11-21T00:00:00.000Z'),
    });
    expect(reader.targets).toEqual([
      { sparkAddress: 'spark1current', walletPubkey: OWNER, current: true },
    ]);
    expect(run.failed.size).toBe(0);
    // Never a false 0 from the current viewer.
    expect(run.balances).toEqual([42]);
    expect(run.fullSyncs).toBe(1);
  });

  it('stores the 0 of an empty current wallet recovered after the newest retirement', async () => {
    // Verified before the rotation, recovered to a new wallet after it: the
    // store lists the recovery time (account.spark_pubkey_current_since).
    const reader = fakeReader(async () => null, true, RETIRED_AT);
    const run = await previousPass(reader, true, {
      ...CURRENT_WALLET,
      verifiedAt: new Date('2026-11-22T00:00:00.000Z'),
    });
    expect(reader.targets).toHaveLength(1);
    expect(run.failed.size).toBe(0);
    expect(run.balances).toEqual([0]);
    expect(run.fullSyncs).toBe(1);
    expect(run.events).not.toContainEqual(
      expect.objectContaining({ reason: 'CurrentWalletUnreadable' }),
    );
  });

  it('stores the 0 of an empty recovered wallet after the member dropped its previous wallet', async () => {
    // Verified before the rotation, recovered after it, then the old wallet is
    // dismissed (DELETE /me/previous-wallets/:sparkPubkey). The recovery time
    // stays on the account (account.spark_pubkey_current_since), so the wallet
    // is still listed as current since after the newest retirement.
    const auth = new InMemoryAuthStore();
    await seedPinnedAccount(auth);
    const recoveredAt = Date.parse('2026-11-22T00:00:00.000Z');
    await stagePendingRecovery(auth, { createdAt: recoveredAt, forwardedAt: recoveredAt });
    expect(
      await auth.commitRecovery({
        accountId: PINNED.accountId,
        newSparkPubkey: PINNED.newSparkPubkey,
        now: recoveredAt,
      }),
    ).toBe('committed');
    expect(await auth.dropPreviousWallet(PINNED.accountId, PINNED.oldSparkPubkey)).toBe(true);
    expect(await auth.listPreviousWallets(PINNED.accountId)).toEqual([]);
    // The verification time alone lies before the newest retirement.
    expect((await auth.getAccount(PINNED.accountId))?.sparkPubkeyVerifiedAt).toBeLessThan(
      RETIRED_AT.getTime(),
    );
    const currentSince = auth.sparkPubkeyCurrentSince(PINNED.accountId);
    expect(currentSince).toBe(recoveredAt);
    const reader = fakeReader(async () => null, true, RETIRED_AT);
    const run = await previousPass(reader, true, {
      ...CURRENT_WALLET,
      verifiedAt: new Date(currentSince as number),
    });
    expect(reader.targets).toHaveLength(1);
    expect(run.failed.size).toBe(0);
    expect(run.balances).toEqual([0]);
    expect(run.fullSyncs).toBe(1);
    expect(run.events).not.toContainEqual(
      expect.objectContaining({ reason: 'CurrentWalletUnreadable' }),
    );
  });

  it('reads a current wallet verified at or before the newest retirement through the reader', async () => {
    for (const verifiedAt of [new Date('2026-11-19T00:00:00.000Z'), RETIRED_AT]) {
      const reader = fakeReader(async () => null, true, RETIRED_AT);
      const run = await previousPass(reader, true, { ...CURRENT_WALLET, verifiedAt });
      expect(reader.targets).toEqual([
        { sparkAddress: 'spark1current', walletPubkey: OWNER, current: true },
      ]);
      // It may still be readable only through the retired viewer it granted.
      expect([...run.failed.values()]).toEqual([true]);
      expect(run.balances).toEqual([]);
      expect(run.events).toContainEqual(
        expect.objectContaining({
          event: 'wallet_transfer.failed',
          reason: 'CurrentWalletUnreadable',
        }),
      );
    }
  });

  it('reads a verified current wallet through the reader when the retirement time is unknown', async () => {
    const reader = fakeReader(async () => null);
    const run = await previousPass(reader, true, {
      ...CURRENT_WALLET,
      verifiedAt: new Date('2026-11-21T00:00:00.000Z'),
    });
    expect(reader.targets).toHaveLength(1);
    expect([...run.failed.values()]).toEqual([true]);
    expect(run.balances).toEqual([]);
  });

  it('stores the 0 balance of a current wallet whose reader chose the current viewer, on an incremental pass with nothing new', async () => {
    const current = sdkLikeViewer(EMPTY);
    const reader = fakeReader(async () => current, true, RETIRED_AT);
    const run = await previousPass(reader, false, CURRENT_WALLET, current);
    expect(reader.targets).toEqual([
      { sparkAddress: 'spark1current', walletPubkey: OWNER, current: true },
    ]);
    expect(run.failed.size).toBe(0);
    expect(reader.forgotten).toEqual([]);
    expect(run.balances).toEqual([0]);
    expect(run.fullSyncs).toBe(0);
  });

  it('still skips the empty incremental snapshot of a previous wallet read through the current viewer', async () => {
    const current = sdkLikeViewer(EMPTY);
    const reader = fakeReader(async () => current, true, RETIRED_AT);
    const run = await previousPass(reader, false, PREVIOUS_WALLET, current);
    expect(run.failed.size).toBe(0);
    expect(run.balances).toEqual([]);
  });

  it('fails the wallet when the probe throws', async () => {
    const run = await previousPass(
      fakeReader(async () => {
        throw new Error('Spark viewer unavailable');
      }),
      true,
    );
    expect([...run.failed.values()]).toEqual([true]);
    expect(run.balances).toEqual([]);
    expect(run.fullSyncs).toBe(0);
  });
});
