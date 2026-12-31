/**
 * Spark side of a shop payment (`docs/shop-stablecoin-payment.md`, Spark):
 * whether the deployment viewer can read a shop's wallet, and one transfer of
 * that wallet by its ID, read through the existing Spark viewer.
 */

import { encodeSparkAddress } from '@/lib/spark-address';
import type { PreviousWalletReader, SparkViewer, SparkViewerTransfer } from '@/lib/spark-viewer';
import type { WalletTransferStore } from '@/lib/wallet-transfer-store';
import { normalizedTransfer } from '@/lib/wallet-transfer-worker';

/** Transfers per page of one lookup. */
const PAGE_SIZE = 100;
/** Pages one lookup reads at most (newest transfers first). */
const MAX_PAGES = 5;

/**
 * `TransferStatus` values of `@buildonspark/spark-sdk` 0.15.0 from which on
 * the sender no longer owns the sats: the sender's key tweak is applied (2),
 * or the receiver is claiming (9, 10, 3, 4) or has claimed (5). The SDK names
 * the other undecided ones (0, 1, 8, 11) `SENDER_PENDING_STATUSES`: "the
 * sender still owns the leaves in these states".
 */
const FINAL_STATUSES: ReadonlySet<number> = new Set([2, 3, 4, 5, 9, 10]);
/** `TransferStatus` values that gave the sats back: expired (6) and returned (7). */
const RETURNED_STATUSES: ReadonlySet<number> = new Set([6, 7]);

/** `final`: the sender cannot take it back; `returned`: it never completes. */
export type SparkTransferState = 'settling' | 'final' | 'returned';

/** One transfer of the shop's wallet as the proof rules need it. */
export interface ShopSparkTransfer {
  /** Transfer ID, lowercase. */
  id: string;
  /** `true` for a plain transfer to this wallet; `false` for an outgoing one or another type. */
  incoming: boolean;
  /** Sats this wallet receives. */
  amountSats: number;
  /** Creation time the Spark network recorded, or `null`. */
  createdAt: Date | null;
  /** Whether the sender can still take it back. */
  state: SparkTransferState;
}

/** Result of {@link ShopSpark.find}. */
export type ShopSparkLookup =
  { kind: 'found'; transfer: ShopSparkTransfer } | { kind: 'not_found' } | { kind: 'unavailable' };

/** What the v2 shop payment needs of Spark. */
export interface ShopSpark {
  /**
   * Whether stored data proves that a deployment viewer reads this wallet. No
   * outside call: the Spark SDK answers empty pages, not an error, for a
   * wallet that granted no viewer, so only a transfer it returned is proof.
   */
  readable(accountId: string, walletPubkey: string): Promise<boolean>;
  /** Read one transfer of the wallet, created after `createdAfter`, until `deadlineMs`. */
  find(
    walletPubkey: string,
    transferId: string,
    createdAfter: Date,
    deadlineMs: number,
  ): Promise<ShopSparkLookup>;
  /**
   * {@link find} for several transfers with one read of the wallet.
   *
   * @returns One lookup for every ID asked.
   */
  findAll(
    walletPubkey: string,
    transferIds: readonly string[],
    createdAfter: Date,
    deadlineMs: number,
  ): Promise<ReadonlyMap<string, ShopSparkLookup>>;
}

/** Collaborators of {@link viewerShopSpark}. */
export interface ViewerShopSparkDeps {
  /** The current deployment viewer. */
  viewer: SparkViewer;
  /** The reader that chooses a viewer per wallet while retired viewers exist, or a viewer. */
  previousWalletViewer?: SparkViewer | PreviousWalletReader | undefined;
  /** Stored transfers the viewer returned. */
  transfers: Pick<WalletTransferStore, 'hasStoredTransfer'>;
  /** Clock in epoch milliseconds. */
  now: () => number;
}

/** Spark for an api without a viewer: never offered, never read. */
export const NO_SHOP_SPARK: ShopSpark = {
  readable: () => Promise.resolve(false),
  find: () => Promise.resolve({ kind: 'unavailable' }),
  findAll: (_walletPubkey, transferIds) =>
    Promise.resolve(
      new Map<string, ShopSparkLookup>(transferIds.map((id) => [id, { kind: 'unavailable' }])),
    ),
};

/**
 * Whether the sender of a transfer can still take it back.
 *
 * @param transfer - The transfer as the viewer returned it.
 * @returns `final` once the sender's key tweak is applied, `returned` for an
 *   expired or returned transfer, otherwise `settling` (an unknown status
 *   included).
 */
function sparkTransferState(transfer: Pick<SparkViewerTransfer, 'status'>): SparkTransferState {
  if (RETURNED_STATUSES.has(transfer.status)) {
    return 'returned';
  }
  return FINAL_STATUSES.has(transfer.status) ? 'final' : 'settling';
}

/**
 * {@link ShopSpark} over the deployment viewer.
 *
 * @param deps - Viewer, per-wallet reader, stored transfers, and clock.
 * @returns The Spark reader of the shop payment.
 */
export function viewerShopSpark(deps: ViewerShopSparkDeps): ShopSpark {
  const viewerOf = async (
    sparkAddress: string,
    walletPubkey: string,
  ): Promise<SparkViewer | null> => {
    const reader = deps.previousWalletViewer;
    if (reader === undefined || !('viewerFor' in reader) || !reader.hasRetiredViewers) {
      return deps.viewer;
    }
    return reader.viewerFor({ sparkAddress, walletPubkey, current: true });
  };
  /** Put what is found into `found` and return what the read says about every other ID. */
  const read = async (
    walletPubkey: string,
    transferIds: readonly string[],
    createdAfter: Date,
    deadlineMs: number,
    found: Map<string, ShopSparkLookup>,
  ): Promise<ShopSparkLookup> => {
    const sparkAddress = encodeSparkAddress(walletPubkey);
    const viewer = await viewerOf(sparkAddress, walletPubkey);
    if (viewer === null) {
      return { kind: 'unavailable' };
    }
    const wanted = new Set(transferIds);
    let offset = 0;
    for (let page = 0; page < MAX_PAGES && deps.now() < deadlineMs; page += 1) {
      const answer = await viewer.transfers({
        sparkAddress,
        limit: PAGE_SIZE,
        offset,
        createdAfter,
      });
      for (const raw of answer.transfers) {
        const transferId = raw.id.toLowerCase();
        if (!wanted.delete(transferId)) {
          continue;
        }
        const row = normalizedTransfer(
          { accountId: '', sparkPubkey: walletPubkey, sparkAddress },
          raw,
          new Date(deps.now()),
        );
        // A row the api cannot read yet is not a decision against the payer.
        found.set(
          transferId,
          row === null
            ? { kind: 'unavailable' }
            : {
                kind: 'found',
                transfer: {
                  id: transferId,
                  incoming: row.direction === 'in' && row.type === 'transfer',
                  amountSats: row.amountSats,
                  createdAt: row.transferCreatedAt,
                  state: sparkTransferState(raw),
                },
              },
        );
      }
      if (wanted.size === 0 || answer.rawCount < PAGE_SIZE || answer.offset <= offset) {
        return { kind: 'not_found' };
      }
      offset = answer.offset;
    }
    return { kind: 'unavailable' };
  };
  const findAll: ShopSpark['findAll'] = async (
    walletPubkey,
    transferIds,
    createdAfter,
    deadlineMs,
  ) => {
    const found = new Map<string, ShopSparkLookup>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const others = await Promise.race([
      read(walletPubkey, transferIds, createdAfter, deadlineMs, found).catch(
        (): ShopSparkLookup => ({ kind: 'unavailable' }),
      ),
      new Promise<ShopSparkLookup>((resolve) => {
        timer = setTimeout(
          () => resolve({ kind: 'unavailable' }),
          Math.max(0, deadlineMs - deps.now()),
        );
      }),
    ]);
    clearTimeout(timer);
    return new Map(transferIds.map((id) => [id, found.get(id) ?? others]));
  };
  return {
    readable: (accountId, walletPubkey) =>
      deps.transfers.hasStoredTransfer(accountId, walletPubkey),
    find: async (walletPubkey, transferId, createdAfter, deadlineMs) =>
      (await findAll(walletPubkey, [transferId], createdAfter, deadlineMs)).get(transferId)!,
    findAll,
  };
}
