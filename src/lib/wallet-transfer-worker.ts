/** Serialized background synchronization of every current and previous Spark wallet. */

import type { Account, AuthStore } from '@/lib/auth/store';
import { effectiveStatus, utcDayKey } from '@/lib/funding';
import type { FundingStore } from '@/lib/funding-store';
import type { GiftStore } from '@/lib/gift-store';
import { pingTodayMedia, type TodayMediaPingDeps } from '@/lib/funding-ping';
import { loadPayoutEligibility, type DailyShopMinimumDeps } from '@/lib/payout-eligibility';
import { logEvent } from '@/lib/log';
import { addUtcDays } from '@/lib/member-habit';
import { bytesToHex } from '@/lib/nostr/kek';
import { receivingAddress } from '@/lib/receiving-address';
import type { PreviousWalletReader, SparkViewer, SparkViewerTransfer } from '@/lib/spark-viewer';
import type { WalletStore } from '@/lib/wallet-store';
import type {
  WalletTransferRecord,
  WalletTransferStatus,
  WalletTransferStore,
  WalletTransferType,
  WalletTransferWallet,
  WalletTokenTransactionStatus,
} from '@/lib/wallet-transfer-store';

/** Default delay between complete wallet sync passes. */
export const WALLET_TRANSFER_INTERVAL_MS = 60_000;

/** Abort a logical SDK call after this period. */
export const WALLET_TRANSFER_CALL_TIMEOUT_MS = 15_000;

const WALLET_TRANSFER_CONCURRENCY = 4;
const WALLET_TRANSFER_PAGE_SIZE = 100;
const WALLET_TRANSFER_OVERLAP_MS = 60 * 60_000;

/** Dependencies for one sync pass and the self-scheduling worker. */
export interface WalletTransferWorkerDeps {
  /**
   * Current deployment viewer: reads current wallets unless
   * `previousWalletViewer` is a reader with retired viewers. Then the reader
   * chooses, and this viewer reads a current wallet that no viewer returned
   * data for only when it became current (verified or recovered) after the
   * newest retirement. Must be the object such a reader holds as its current
   * viewer.
   */
  viewer: SparkViewer;
  /**
   * Viewer for previous wallets (`previous: true`). A plain viewer reads them
   * directly; a reader (`previousWalletSparkViewer`) chooses per wallet the
   * viewer that returns data. A reader with retired viewers also reads every
   * current wallet, with the current viewer probed first; when no viewer
   * returns data, a current wallet that became current after its
   * `newestRetiredAt` is read through `viewer` and its 0 is stored. Omitted →
   * `viewer`.
   */
  previousWalletViewer?: SparkViewer | PreviousWalletReader | undefined;
  transfers: WalletTransferStore;
  balances: Pick<WalletStore, 'recordBalance'>;
  auth: Pick<AuthStore, 'getAccount' | 'hasRecoveryShareForVerifiedWallet'>;
  funding: Pick<FundingStore, 'getByAccountId'>;
  gifts?: Pick<GiftStore, 'listOutbound'>;
  ping: TodayMediaPingDeps;
  now: () => number;
  /**
   * Hears of every transfer of an account a read inserted or updated, as soon
   * as it is stored and before the read goes on; `isPass` is `true` for the
   * periodic pass and `false` for a requested read. It must not throw, and
   * the read does not wait for it.
   */
  onTransfer?: (accountId: string, transferId: string, isPass: boolean) => void;
  /**
   * Hears after a read of a current wallet whether the read returned any
   * data. A read asks for the newest stored transfer again, so a wallet that
   * had one and now returns nothing no longer grants the viewer access. A
   * failed read is not reported. It must not throw.
   */
  onWalletRead?: (accountId: string, walletPubkey: string, hasData: boolean) => void;
}

/** What one wallet read changed. */
interface WalletReadChanges {
  inserted: number;
  updated: number;
}

function transferType(value: number): WalletTransferType {
  switch (value) {
    case 0:
      return 'preimage_swap';
    case 1:
      return 'cooperative_exit';
    case 2:
      return 'transfer';
    case 3:
      return 'utxo_swap';
    case 4:
      return 'primary_swap_v3';
    case 5:
      return 'counter_swap_v3';
    case 30:
      return 'swap';
    case 40:
      return 'counter_swap';
    default:
      return 'unrecognized';
  }
}

function transferStatus(value: number): WalletTransferStatus {
  if (value === 5) return 'completed';
  if (value === 6) return 'expired';
  if (value === 7) return 'returned';
  return 'pending';
}

function receiverStatuses(rows: ReadonlyArray<{ status: number }>): WalletTransferStatus {
  if (rows.every((row) => row.status === 6)) return 'completed';
  if (rows.some((row) => row.status === 7)) return 'cancelled';
  return 'pending';
}

function outboundReceiverStatus(
  receivers: ReadonlyArray<{ id: string; status: number }>,
  leaves: ReadonlyArray<{ receiverId: string }>,
  aggregateStatus: WalletTransferStatus,
): WalletTransferStatus {
  const receiverById = new Map(
    receivers.filter((receiver) => receiver.id !== '').map((receiver) => [receiver.id, receiver]),
  );
  if (
    leaves.length > 0 &&
    leaves.every((leaf) => receiverById.get(leaf.receiverId)?.status === 6)
  ) {
    return 'completed';
  }
  if (leaves.some((leaf) => receiverById.get(leaf.receiverId)?.status === 7)) {
    return 'cancelled';
  }
  if (aggregateStatus === 'expired' || aggregateStatus === 'returned') {
    return aggregateStatus;
  }
  return 'pending';
}

function tokenStatus(value: number): WalletTokenTransactionStatus {
  if (value === 0) return 'started';
  if (value === 1) return 'signed';
  if (value === 5) return 'revealed';
  if (value === 2) return 'finalized';
  if (value === 3 || value === 4) return 'cancelled';
  return 'unknown';
}

function publicKey(value: Uint8Array): string | null {
  const key = bytesToHex(value);
  return /^0[23][0-9a-f]{64}$/.test(key) ? key : null;
}

function safeSum(values: readonly number[]): number | null {
  let sum = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    sum += value;
    if (!Number.isSafeInteger(sum)) return null;
  }
  return sum;
}

/**
 * The stored facts of one viewer transfer, seen from `wallet`.
 *
 * @param wallet - The wallet that was read.
 * @param transfer - The transfer the viewer returned.
 * @param seenAt - Read time.
 * @returns The record, or `null` when the wallet has no part in the transfer
 *   or its amount or counterparty cannot be read.
 */
export function normalizedTransfer(
  wallet: WalletTransferWallet,
  transfer: SparkViewerTransfer,
  seenAt: Date,
): WalletTransferRecord | null {
  let direction: 'in' | 'out' | null = null;
  let counterpartyPubkey: string | null = null;
  let counterpartyPubkeys: string[] = [];
  let amountSats: number | null = null;
  let status: WalletTransferStatus | null = null;
  if (transfer.senders.length > 0 || transfer.receivers.length > 0) {
    const senders = transfer.senders.map((sender) => ({
      ...sender,
      key: publicKey(sender.identityPublicKey),
    }));
    const receivers = transfer.receivers.map((receiver) => ({
      ...receiver,
      key: publicKey(receiver.identityPublicKey),
    }));
    const senderIds = new Set(
      senders
        .filter((sender) => sender.id !== '' && sender.key === wallet.sparkPubkey)
        .map((sender) => sender.id),
    );
    const receiverRows = receivers.filter(
      (receiver) => receiver.id !== '' && receiver.key === wallet.sparkPubkey,
    );
    const receiverIds = new Set(receiverRows.map((receiver) => receiver.id));
    if (senderIds.size > 0) {
      direction = 'out';
      const leaves = transfer.leaves.filter((leaf) => senderIds.has(leaf.senderId));
      amountSats = safeSum(leaves.map((leaf) => leaf.value));
      status = outboundReceiverStatus(receivers, leaves, transferStatus(transfer.status));
      counterpartyPubkeys = outboundCounterpartiesOf(receivers, leaves, wallet.sparkPubkey);
      counterpartyPubkey = counterpartyPubkeys[0] ?? null;
    } else if (receiverIds.size > 0) {
      direction = 'in';
      const leaves = transfer.leaves.filter((leaf) => receiverIds.has(leaf.receiverId));
      amountSats = safeSum(leaves.map((leaf) => leaf.value));
      status = receiverStatuses(receiverRows);
      counterpartyPubkeys = inboundCounterpartiesOf(senders, leaves);
      counterpartyPubkey = counterpartyPubkeys[0] ?? null;
    }
  } else {
    const sender = publicKey(transfer.senderIdentityPublicKey);
    const receiver = publicKey(transfer.receiverIdentityPublicKey);
    direction =
      sender === wallet.sparkPubkey ? 'out' : receiver === wallet.sparkPubkey ? 'in' : null;
    counterpartyPubkey = direction === 'out' ? receiver : sender;
    counterpartyPubkeys = counterpartyPubkey === null ? [] : [counterpartyPubkey];
    amountSats = transfer.totalValue;
  }
  if (
    direction === null ||
    counterpartyPubkey === null ||
    transfer.id === '' ||
    amountSats === null ||
    !Number.isSafeInteger(amountSats) ||
    amountSats < 0
  ) {
    return null;
  }
  return {
    accountId: wallet.accountId,
    walletPubkey: wallet.sparkPubkey,
    transferId: transfer.id,
    direction,
    type: transferType(transfer.type),
    status: status ?? transferStatus(transfer.status),
    amountSats,
    counterpartyPubkey,
    counterpartyPubkeys,
    sparkInvoice: transfer.sparkInvoice === '' ? null : transfer.sparkInvoice,
    transferCreatedAt: transfer.createdTime ?? null,
    transferUpdatedAt: transfer.updatedTime ?? null,
    seenAt,
  };
}

function timed<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Spark viewer timeout')),
        WALLET_TRANSFER_CALL_TIMEOUT_MS,
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function createdAfterOf(state: {
  newestCreatedAt: Date | null;
  oldestPendingCreatedAt: Date | null;
  pendingWithoutCreatedAt: boolean;
}): Date | undefined {
  if (state.pendingWithoutCreatedAt) return undefined;
  const candidates = [
    state.newestCreatedAt === null
      ? null
      : state.newestCreatedAt.getTime() - WALLET_TRANSFER_OVERLAP_MS,
    state.oldestPendingCreatedAt === null ? null : state.oldestPendingCreatedAt.getTime() - 1,
  ].filter((value): value is number => value !== null);
  return candidates.length === 0 ? undefined : new Date(Math.min(...candidates));
}

async function storeTokenTransactions(
  deps: Pick<WalletTransferWorkerDeps, 'transfers'>,
  wallet: WalletTransferWallet,
  transactions: Awaited<ReturnType<SparkViewer['tokenTransactions']>>['transactions'],
  seenAt: Date,
): Promise<void> {
  for (const transaction of transactions) {
    await deps.transfers.upsertTokenTransaction({
      accountId: wallet.accountId,
      walletPubkey: wallet.sparkPubkey,
      transactionHash: transaction.hash,
      tokenIdentifier: transaction.tokenIdentifier,
      direction: transaction.direction,
      amount: transaction.amount,
      counterpartyPubkeys: transaction.counterpartyPubkeys,
      inputCount: transaction.inputCount,
      resolvedInputCount: transaction.resolvedInputCount,
      sparkInvoices: transaction.sparkInvoices,
      type: transaction.type,
      status: tokenStatus(transaction.status),
      transactionCreatedAt: transaction.createdTime ?? null,
      transactionExpiryAt: transaction.expiryTime ?? null,
      seenAt,
    });
  }
}

function tokenInputsUnresolved(
  transactions: Awaited<ReturnType<SparkViewer['tokenTransactions']>>['transactions'],
): boolean {
  return transactions.some(
    (transaction) => transaction.resolvedInputCount < transaction.inputCount,
  );
}

/**
 * Error of a wallet that no viewer in the chain returned data for while
 * retired viewers exist (never a current wallet that became current after
 * the newest retirement, whose 0 is stored instead). Logged as
 * `wallet_transfer.failed` with reason
 * `PreviousWalletUnreadable` (previous wallet) or `CurrentWalletUnreadable`
 * (current wallet); the wallet gets the usual backoff.
 *
 * @param wallet - The wallet that was read.
 * @returns The error; nothing was written for the wallet.
 */
function walletUnreadable(wallet: WalletTransferWallet): Error {
  const previous = wallet.previous === true;
  const error = new Error(
    `No Spark viewer returned data for this ${previous ? 'previous' : 'current'} wallet`,
  );
  error.name = previous ? 'PreviousWalletUnreadable' : 'CurrentWalletUnreadable';
  return error;
}

/**
 * `true` when a current wallet became current (verified or recovered, by
 * `verifiedAt` from `account.spark_pubkey_current_since`, which dropping a
 * previous wallet does not change) after the newest retired viewer was
 * retired. Used only after no viewer returned
 * data for it: such a wallet is new since the rotation, so its 0 is a real
 * balance sync rather than a read through a viewer it never granted.
 *
 * @param wallet - A current wallet.
 * @param reader - The reader with retired viewers.
 * @returns `false` when either time is unknown or the wallet became current
 *   at or before the newest retirement.
 */
function verifiedAfterNewestRetirement(
  wallet: WalletTransferWallet,
  reader: PreviousWalletReader,
): boolean {
  const retiredAt = reader.newestRetiredAt;
  return (
    wallet.verifiedAt !== undefined &&
    retiredAt !== undefined &&
    wallet.verifiedAt.getTime() > retiredAt.getTime()
  );
}

/**
 * The viewer to read `wallet` with. A previous wallet cannot grant a new
 * viewer: after a KEK rotation only the viewer it granted while it was
 * current can read it, and the Spark SDK reads 0 and empty pages through any
 * other. A current wallet grants the new viewer only when the member next
 * opens the app; until then only a retired viewer it granted reads it. So
 * while retired viewers exist, every previous and every current wallet goes
 * through the reader (a current wallet with the current viewer probed first),
 * which chooses the viewer within the call timeout. When no viewer returns
 * data, a current wallet that became current after the newest retirement
 * (verified or recovered after it) is read through `deps.viewer` and its 0
 * is stored: every viewer reads the same 0 for it. Any other wallet without
 * data fails as unreadable. Without retired viewers every current wallet uses
 * `deps.viewer` directly.
 *
 * @param deps - Worker collaborators.
 * @param wallet - Wallet to read.
 * @returns The viewer, and the reader when one chose it (`undefined` for
 *   `deps.viewer` used directly or as the fallback).
 * @throws walletUnreadable when the reader chose no viewer and the fallback
 *   does not apply; the probe error when a probe failed and no viewer had
 *   data.
 */
async function viewerOf(
  deps: WalletTransferWorkerDeps,
  wallet: WalletTransferWallet,
): Promise<{ viewer: SparkViewer; reader: PreviousWalletReader | undefined }> {
  const previous = wallet.previous === true;
  const candidate = deps.previousWalletViewer ?? deps.viewer;
  if (!('viewerFor' in candidate)) {
    return { viewer: previous ? candidate : deps.viewer, reader: undefined };
  }
  if (!previous && !candidate.hasRetiredViewers) {
    return { viewer: deps.viewer, reader: undefined };
  }
  const viewer = await timed(
    candidate.viewerFor({
      sparkAddress: wallet.sparkAddress,
      walletPubkey: wallet.sparkPubkey,
      replacedAt: wallet.replacedAt,
      ...(previous ? {} : { current: true }),
    }),
  );
  if (viewer === null) {
    if (!previous && verifiedAfterNewestRetirement(wallet, candidate)) {
      // No viewer returned data: the 0 and empty pages are true for every viewer.
      return { viewer: deps.viewer, reader: undefined };
    }
    if (!previous) deps.onWalletRead?.(wallet.accountId, wallet.sparkPubkey, false);
    throw walletUnreadable(wallet);
  }
  return { viewer, reader: candidate };
}

async function syncWallet(
  deps: WalletTransferWorkerDeps,
  wallet: WalletTransferWallet,
  isPass: boolean,
  changes: WalletReadChanges,
): Promise<void> {
  const { viewer, reader } = await viewerOf(deps, wallet);
  // Any transfer, token transaction, or balance above 0 this read returned.
  let sawData = false;
  const state = await deps.transfers.syncState(wallet.accountId, wallet.sparkPubkey);
  const today = utcDayKey(deps.now());
  const fullScan =
    state.lastFullSyncAt === null || utcDayKey(state.lastFullSyncAt.getTime()) !== today;
  const createdAfter = fullScan ? undefined : createdAfterOf(state);
  let offset = 0;
  const yesterday = addUtcDays(today, -1);
  const seenOffsets = new Set<number>([0]);
  for (;;) {
    const page = await timed(
      viewer.transfers({
        sparkAddress: wallet.sparkAddress,
        limit: WALLET_TRANSFER_PAGE_SIZE,
        offset,
        ...(createdAfter === undefined ? {} : { createdAfter }),
      }),
    );
    if (page.rawCount > 0) sawData = true;
    const seenAt = new Date(deps.now());
    for (const transfer of page.transfers) {
      const row = normalizedTransfer(wallet, transfer, seenAt);
      if (row === null) continue;
      const outcome = await deps.transfers.upsertTransfer(row);
      if (outcome.inserted) changes.inserted += 1;
      if (outcome.updated) changes.updated += 1;
      if (outcome.inserted || outcome.updated) {
        // At once: the pages, token reads, and balance read that follow can take seconds or fail.
        deps.onTransfer?.(wallet.accountId, row.transferId, isPass);
      }
    }
    if (shouldStopTransferPaging(page)) break;
    if (seenOffsets.has(page.offset)) {
      throw new Error('Spark viewer transfer offset did not advance');
    }
    seenOffsets.add(page.offset);
    offset = page.offset;
  }

  const tokenCreatedAfter = fullScan
    ? undefined
    : createdAfterOf({
        newestCreatedAt: state.newestTokenCreatedAt ?? null,
        oldestPendingCreatedAt: state.oldestPendingTokenCreatedAt ?? null,
        pendingWithoutCreatedAt: state.pendingTokenWithoutCreatedAt ?? false,
      });
  let cursor: string | undefined;
  const seenTokenCursors = new Set<string>();
  let unresolvedTokenInputs = false;
  for (;;) {
    const page = await timed(
      viewer.tokenTransactions({
        sparkAddress: wallet.sparkAddress,
        walletPubkey: wallet.sparkPubkey,
        pageSize: WALLET_TRANSFER_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      }),
    );
    if (page.rawCount > 0) sawData = true;
    const seenAt = new Date(deps.now());
    await storeTokenTransactions(deps, wallet, page.transactions, seenAt);
    const ownerResolution = page.ownerResolution;
    let latestTransactions = page.transactions;
    if (ownerResolution !== undefined) {
      let ownerPage: Awaited<ReturnType<typeof ownerResolution.next>> | undefined;
      try {
        ownerPage = await timed(ownerResolution.next());
      } catch {
        // The lookup owns failure invalidation. A caller timeout keeps its
        // process-local progress so a late result is reusable on the next tick.
      }
      if (ownerPage !== undefined) {
        latestTransactions = ownerPage.transactions;
        await storeTokenTransactions(deps, wallet, latestTransactions, new Date(deps.now()));
      }
    }
    if (tokenInputsUnresolved(latestTransactions)) unresolvedTokenInputs = true;
    if (
      (!fullScan && tokenPagePrecedes(page.transactions, tokenCreatedAfter)) ||
      page.rawCount < WALLET_TRANSFER_PAGE_SIZE ||
      !page.hasNextPage
    ) {
      break;
    }
    if (page.nextCursor === null || seenTokenCursors.has(page.nextCursor)) {
      throw new Error('Spark viewer token cursor did not advance');
    }
    seenTokenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  const catchUpKey = `${wallet.accountId}\u0000${today}`;
  const successful = successfulCatchUpPingsFor(deps.transfers, today);
  const retries = catchUpPingRetriesFor(deps.transfers, today);
  if (!successful.has(catchUpKey) && (retries.get(catchUpKey)?.retryAt ?? 0) <= deps.now()) {
    successful.add(catchUpKey);
    let keepCatchUpClaim = false;
    try {
      // Every daily minimum is at least 1 sat, so a window without any shop
      // payment skips the account and gift reads.
      const shopPayments = memoizedShopPayments(deps.transfers);
      if (await shopPayments.hasShopPayment(wallet.accountId, yesterday, today)) {
        const account = await deps.auth.getAccount(wallet.accountId);
        if (
          account !== undefined &&
          !(await hasRecordedPayoutToday(deps.gifts, account.username, today))
        ) {
          const nowMs = deps.now();
          const memo = catchUpMemo(deps, account, shopPayments);
          const payout = await loadPayoutEligibility(
            deps.funding,
            deps.auth,
            account,
            nowMs,
            deps.ping.recoveryShareRequiredFrom ?? null,
            shopPayments,
            today,
            1,
            memo.dailyShop,
          );
          if (payout.eligible) {
            const result = await pingTodayMedia(
              memo.ping,
              account,
              nowMs,
              effectiveStatus(payout.grant, nowMs),
              true,
            );
            if (result === 'failed') {
              delayCatchUpRetry(retries, catchUpKey, nowMs);
            } else if (result === 'sent') {
              retries.delete(catchUpKey);
              keepCatchUpClaim = true;
            }
          }
        }
      }
    } catch (error) {
      delayCatchUpRetry(retries, catchUpKey, deps.now());
      logEvent('wallet_transfer.catch_up_failed', {
        accountId: wallet.accountId,
        reason: error instanceof Error ? error.name : 'unknown',
      });
    } finally {
      if (!keepCatchUpClaim) successful.delete(catchUpKey);
    }
  }

  const balance = await timed(viewer.balance(wallet.sparkAddress));
  if (balance > 0) sawData = true;
  if (wallet.previous !== true) {
    deps.onWalletRead?.(wallet.accountId, wallet.sparkPubkey, sawData);
  }
  // With retired viewers, a read that returned nothing through a viewer the
  // wallet may not (or no longer) grant never stores a 0 balance nor
  // completes a full scan: a previous wallet read through any viewer, or a
  // current wallet read through a retired viewer (the chosen one may have
  // lost the grant). A full scan that saw nothing forgets the choice and
  // fails, so the next read probes the chain again; an incremental read with
  // nothing new only skips the snapshot. A current wallet the reader chose
  // the current viewer for has granted it (the reader checks that grant on
  // every read and moves the wallet to a retired viewer that has data), so
  // its empty read is a real balance sync and is stored, as is the fallback read
  // of a wallet that became current after the newest retirement (`reader` is
  // `undefined` then).
  if (
    reader?.hasRetiredViewers === true &&
    !sawData &&
    (wallet.previous === true || viewer !== deps.viewer)
  ) {
    if (!fullScan) return;
    reader.forget(wallet.sparkAddress);
    throw walletUnreadable(wallet);
  }
  const observedAt = new Date(deps.now());
  await deps.balances.recordBalance({
    id: crypto.randomUUID(),
    accountId: wallet.accountId,
    walletPubkey: wallet.sparkPubkey,
    balanceSats: balance,
    syncedAt: observedAt,
    receivedAt: observedAt,
  });
  if (fullScan && !unresolvedTokenInputs) {
    await deps.transfers.markFullSync(wallet.accountId, wallet.sparkPubkey, observedAt);
  }
}

/**
 * Sync one wallet and log the outcome with the account id only.
 *
 * @param deps - Worker collaborators.
 * @param wallet - Wallet to read.
 * @param isPass - `true` for the periodic pass, `false` for a requested read.
 * @returns `false` when the read failed (logged as `wallet_transfer.failed`).
 */
async function syncAndLog(
  deps: WalletTransferWorkerDeps,
  wallet: WalletTransferWallet,
  isPass: boolean,
): Promise<boolean> {
  const changes: WalletReadChanges = { inserted: 0, updated: 0 };
  try {
    await syncWallet(deps, wallet, isPass, changes);
    if (changes.inserted + changes.updated > 0) {
      logEvent('wallet_transfer.synced', {
        accountId: wallet.accountId,
        inserted: changes.inserted,
        updated: changes.updated,
      });
    }
    return true;
  } catch (error) {
    logEvent('wallet_transfer.failed', {
      accountId: wallet.accountId,
      reason: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

/**
 * Synchronize all due wallets once, at most four at a time.
 *
 * @param deps - Viewer, stores, catch-up ping collaborators, and clock.
 * @param retryAfter - Per-wallet epoch deadlines; later wallets are skipped.
 * @returns Attempt-state map: true for failures and false for backoff skips.
 */
export async function runWalletTransferTick(
  deps: WalletTransferWorkerDeps,
  retryAfter: ReadonlyMap<string, number> = new Map(),
): Promise<Map<string, boolean>> {
  const wallets = await deps.transfers.listWallets();
  const failed = new Map<string, boolean>();
  for (let start = 0; start < wallets.length; start += WALLET_TRANSFER_CONCURRENCY) {
    await Promise.all(
      wallets.slice(start, start + WALLET_TRANSFER_CONCURRENCY).map(async (wallet) => {
        const key = `${wallet.accountId}\u0000${wallet.sparkPubkey}`;
        if ((retryAfter.get(key) ?? 0) > deps.now()) {
          failed.set(key, false);
          return;
        }
        if (!(await syncAndLog(deps, wallet, true))) failed.set(key, true);
      }),
    );
  }
  return failed;
}

/** Handle of {@link startWalletTransferWorker}. */
export interface WalletTransferWorkerHandle {
  /** Stop future passes and extra reads. */
  stop: () => void;
  /**
   * Read one wallet now, outside the pass schedule. At most one extra read
   * runs per wallet; a request while it runs queues one more read after it,
   * and further requests add nothing. At most four extra reads run at once;
   * a request beyond that, for a key that is not a wallet, or after `stop`
   * is dropped and the wallet waits for the next pass. Never throws; a failed
   * read logs `wallet_transfer.failed` like a pass.
   */
  readNow: (walletPubkey: string) => void;
  /**
   * Compare one wallet with the source now and wait for the result. One
   * comparison runs per wallet; callers that come while it runs share one more
   * after it, so every answer comes from a read that started after the call.
   * Never rejects.
   *
   * @returns `true` when the wallet was read completely; `false` when a read
   *   failed, the key is no wallet, or after `stop`.
   */
  compareNow: (walletPubkey: string) => Promise<boolean>;
}

/**
 * Start an immediate serialized pass and self-schedule later passes.
 *
 * @param deps - Viewer, stores, catch-up ping collaborators, and clock.
 * @param intervalMs - Base tick interval, default 60 seconds.
 * @returns Handle that stops future schedules and reads one wallet on request.
 */
export function startWalletTransferWorker(
  deps: WalletTransferWorkerDeps,
  intervalMs: number = WALLET_TRANSFER_INTERVAL_MS,
): WalletTransferWorkerHandle {
  let stopped = false;
  const reading = new Set<string>();
  const again = new Set<string>();
  const readNow = (walletPubkey: string): void => {
    const key = walletPubkey.toLowerCase();
    if (stopped || !/^0[23][0-9a-f]{64}$/.test(key)) return;
    if (reading.has(key)) {
      again.add(key);
      return;
    }
    if (reading.size >= WALLET_TRANSFER_CONCURRENCY) return;
    reading.add(key);
    void readWallets(deps, key).finally(() => {
      reading.delete(key);
      if (again.delete(key)) readNow(key);
    });
  };
  const comparisons = new Map<
    string,
    { running: Promise<boolean>; next?: Promise<boolean> | undefined }
  >();
  const compare = (key: string): Promise<boolean> => {
    const running = stopped ? Promise.resolve(false) : readWallets(deps, key);
    comparisons.set(key, { running });
    // Runs before the follower of this comparison starts and enters itself.
    return running.finally(() => comparisons.delete(key));
  };
  const compareNow = (walletPubkey: string): Promise<boolean> => {
    const key = walletPubkey.toLowerCase();
    const comparison = comparisons.get(key);
    if (comparison === undefined) return compare(key);
    return (comparison.next ??= comparison.running.then(() => compare(key)));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempts = new Map<string, number>();
  const retryAfter = new Map<string, number>();
  const tick = (): void => {
    void runWalletTransferTick(deps, retryAfter)
      .then((failed) => {
        for (const key of [...attempts.keys()]) {
          if (!failed.has(key)) {
            attempts.delete(key);
            retryAfter.delete(key);
          }
        }
        for (const [key, didFail] of failed) {
          if (!didFail) continue;
          const count = (attempts.get(key) ?? 0) + 1;
          attempts.set(key, count);
          retryAfter.set(
            key,
            deps.now() + Math.min(60 * 60_000, intervalMs * 2 ** Math.min(count, 6)),
          );
        }
      })
      .catch((error: unknown) => {
        logEvent('wallet_transfer.failed', {
          accountId: 'all',
          reason: error instanceof Error ? error.name : 'unknown',
        });
      })
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };
  tick();
  return {
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
    readNow,
    compareNow,
  };
}

/**
 * Read every listed wallet with this key once (normally one), logging like a pass.
 *
 * @param deps - Worker collaborators.
 * @param walletPubkey - Lower-case wallet identity key.
 * @returns `true` when there is such a wallet and every read succeeded; never rejects.
 */
async function readWallets(deps: WalletTransferWorkerDeps, walletPubkey: string): Promise<boolean> {
  let wallets: WalletTransferWallet[];
  try {
    wallets = (await deps.transfers.listWallets()).filter(
      (wallet) => wallet.sparkPubkey === walletPubkey,
    );
  } catch (error) {
    logEvent('wallet_transfer.failed', {
      accountId: 'all',
      reason: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
  let ok = wallets.length > 0;
  for (const wallet of wallets) {
    if (!(await syncAndLog(deps, wallet, false))) ok = false;
  }
  return ok;
}

function outboundCounterpartiesOf(
  receivers: ReadonlyArray<{ id: string; key: string | null }>,
  leaves: ReadonlyArray<{ receiverId: string }>,
  walletPubkey: string,
): string[] {
  const receiverById = new Map(
    receivers
      .filter((receiver) => receiver.id !== '')
      .map((receiver) => [receiver.id, receiver.key]),
  );
  const candidates = new Set(leaves.map((leaf) => receiverById.get(leaf.receiverId) ?? null));
  const external = [...candidates]
    .filter((key): key is string => key !== null && key !== walletPubkey)
    .sort();
  return external.length > 0
    ? external
    : [...candidates].filter((key): key is string => key === walletPubkey);
}

function inboundCounterpartiesOf(
  senders: ReadonlyArray<{ id: string; key: string | null }>,
  leaves: ReadonlyArray<{ senderId: string }>,
): string[] {
  const senderById = new Map(
    senders.filter((sender) => sender.id !== '').map((sender) => [sender.id, sender.key]),
  );
  const candidates = new Set(leaves.map((leaf) => senderById.get(leaf.senderId) ?? null));
  return [...candidates].filter((key): key is string => key !== null).sort();
}

function tokenPagePrecedes(
  transactions: ReadonlyArray<{ createdTime: Date | undefined }>,
  createdAfter: Date | undefined,
): boolean {
  return (
    createdAfter !== undefined &&
    transactions.length > 0 &&
    transactions.every(
      (transaction) =>
        transaction.createdTime !== undefined &&
        transaction.createdTime.getTime() < createdAfter.getTime(),
    )
  );
}

const successfulCatchUpPings = new WeakMap<WalletTransferStore, Set<string>>();
const catchUpPingRetries = new WeakMap<
  WalletTransferStore,
  Map<string, { attempts: number; retryAt: number }>
>();

function successfulCatchUpPingsFor(store: WalletTransferStore, today: string): Set<string> {
  const successes = successfulCatchUpPings.get(store) ?? new Set<string>();
  for (const key of successes) if (!key.endsWith(`\u0000${today}`)) successes.delete(key);
  successfulCatchUpPings.set(store, successes);
  return successes;
}

function catchUpPingRetriesFor(
  store: WalletTransferStore,
  today: string,
): Map<string, { attempts: number; retryAt: number }> {
  const retries = catchUpPingRetries.get(store) ?? new Map();
  for (const key of retries.keys()) if (!key.endsWith(`\u0000${today}`)) retries.delete(key);
  catchUpPingRetries.set(store, retries);
  return retries;
}

function delayCatchUpRetry(
  retries: Map<string, { attempts: number; retryAt: number }>,
  key: string,
  nowMs: number,
): void {
  const attempts = (retries.get(key)?.attempts ?? 0) + 1;
  retries.set(key, {
    attempts,
    retryAt:
      nowMs + Math.min(60 * 60_000, WALLET_TRANSFER_INTERVAL_MS * 2 ** Math.min(attempts, 6)),
  });
}

async function hasRecordedPayoutToday(
  gifts: Pick<GiftStore, 'listOutbound'> | undefined,
  username: string | null | undefined,
  today: string,
): Promise<boolean> {
  if (gifts === undefined) return false;
  const handle = (username ?? '').trim().toLowerCase();
  if (handle === '') return false;
  return (await gifts.listOutbound()).some((gift) => {
    const recipient = gift.recipientWosUser.trim().toLowerCase().split('@')[0]!;
    return (
      (gift.kind === 'daily' || gift.kind === 'welcome') &&
      recipient === handle &&
      utcDayKey(gift.paidAt.getTime()) === today
    );
  });
}

function shouldStopTransferPaging(page: {
  rawCount?: number | null;
  transfers: ReadonlyArray<unknown>;
  offset: number;
}): boolean {
  const rawCount = page.rawCount ?? page.transfers.length;
  return rawCount < WALLET_TRANSFER_PAGE_SIZE || page.offset < 0;
}

/**
 * Shop-payment checks that read the summed sats of each account and window
 * once, however many minimums are compared against it.
 *
 * @param store - Transfer store that sums qualifying shop payments.
 * @returns A `hasShopPayment` view over memoized sums.
 */
function memoizedShopPayments(
  store: Pick<WalletTransferStore, 'shopPaymentSats'>,
): Pick<WalletTransferStore, 'hasShopPayment'> {
  const sums = new Map<string, Promise<number>>();
  return {
    hasShopPayment: async (accountId, fromUtcDay, toUtcDay, minSats = 1) => {
      const key = `${accountId}\u0000${fromUtcDay}\u0000${toUtcDay}`;
      let sum = sums.get(key);
      if (sum === undefined) {
        sum = store.shopPaymentSats(accountId, fromUtcDay, toUtcDay);
        sums.set(key, sum);
      }
      return (await sum) >= minSats;
    },
  };
}

/**
 * Memoized daily roster and stored spot views for one catch-up ping.
 *
 * @param deps - Worker collaborators.
 * @param account - Paying account (the daily minimum needs its address).
 * @param transfers - Memoized shop-payment checks for this sync.
 * @returns The daily-minimum collaborators and the ping deps that reuse them.
 */
function catchUpMemo(
  deps: WalletTransferWorkerDeps,
  account: Account,
  transfers: Pick<WalletTransferStore, 'hasShopPayment'>,
): {
  dailyShop: DailyShopMinimumDeps;
  ping: TodayMediaPingDeps;
} {
  let rosterRead:
    Promise<Awaited<ReturnType<NonNullable<TodayMediaPingDeps['roster']>['get']>>> | undefined;
  const roster = deps.ping.roster;
  const rosterView =
    roster === undefined
      ? undefined
      : {
          get: () => (rosterRead ??= roster.get()),
        };
  let spotRead:
    Promise<Awaited<ReturnType<NonNullable<TodayMediaPingDeps['fxSpot']>['latest']>>> | undefined;
  const fxSpot = deps.ping.fxSpot;
  const spotView =
    fxSpot === undefined
      ? undefined
      : {
          latest: () => (spotRead ??= fxSpot.latest()),
        };
  const address = receivingAddress(account, deps.ping.lnurlServer);
  return {
    dailyShop: {
      ...(rosterView === undefined ? {} : { roster: rosterView }),
      ...(spotView === undefined ? {} : { fxSpot: spotView }),
      ...(address === null ? {} : { address: address.address }),
    },
    ping: {
      ...deps.ping,
      ...(rosterView === undefined ? {} : { roster: rosterView }),
      ...(spotView === undefined ? {} : { fxSpot: spotView }),
      walletTransfers: transfers,
    },
  };
}
