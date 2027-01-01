/**
 * Spark side of a shop payment (`docs/shop-stablecoin-payment.md`, Spark):
 * whether the deployment viewer can read a shop's wallet, and one transfer of
 * that wallet by its ID, read through the existing Spark viewer.
 */

import { errorLogFields, logEvent } from '@/lib/log';
import { encodeSparkAddress } from '@/lib/spark-address';
import type { PreviousWalletReader, SparkViewer, SparkViewerTransfer } from '@/lib/spark-viewer';
import { normalizedTransfer } from '@/lib/wallet-transfer-worker';

/** Data a read returned proves for this long that the viewer reads the wallet (one pass a minute). */
const EVIDENCE_MAX_AGE_MS = 10 * 60_000;
/** An event stream is opened again after this time, for an operator that sends no heartbeat. */
const WATCH_RENEW_MS = 5 * 60_000;
/**
 * A stream has to open within this time, and an operator that sends
 * heartbeats, one every 5 s, may leave none out for this long.
 */
const WATCH_SILENT_MS = 15_000;
/** A stream that held this long counts as good: the pauses after a break start small again. */
const WATCH_STABLE_MS = 30_000;
/** Longest pause before a broken stream is opened again (the first one is 1 s). */
const WATCH_MAX_PAUSE_MS = 60_000;
/**
 * Wallets followed at once. The streams share one HTTP/2 connection, on which
 * a server should allow at least 100 (RFC 9113, 6.5.2).
 */
const WATCH_MAX_WALLETS = 50;
/** Wallets followed for one client's reports of transfers nobody has seen. */
const WATCH_MAX_UNSEEN_PER_CLIENT = 5;
/** gRPC status of a viewer the wallet does not (or no longer) grant. */
const GRPC_PERMISSION_DENIED = 7;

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
  /**
   * The Spark invoice the transfer paid, or `null` for a transfer to the plain
   * address. An invoice belongs to the debt it was issued for.
   */
  sparkInvoice: string | null;
  /**
   * What the check of the api's Spark invoices found (`shop-spark-debts.ts`):
   * the transfer paid one of them, or an invoice the api did not issue. The
   * viewer never sets it.
   */
  debt?: 'own' | 'foreign';
  /**
   * `true` when that check had no answer, so a final transfer counts as
   * settling. The viewer never sets it.
   */
  isDebtOpen?: true;
  /** Sats this wallet receives. */
  amountSats: number;
  /** Creation time the Spark network recorded, or `null`. */
  createdAt: Date | null;
  /** Whether the sender can still take it back. */
  state: SparkTransferState;
  /**
   * From when on the operator may end it while it settles, or `null` when it
   * names no such time. The time alone returns no sats: only `state` does.
   */
  expiresAt: Date | null;
}

/** Result of {@link ShopSpark.find}. */
export type ShopSparkLookup =
  { kind: 'found'; transfer: ShopSparkTransfer } | { kind: 'not_found' } | { kind: 'unavailable' };

/** What the v2 shop payment needs of Spark. */
export interface ShopSpark {
  /**
   * Whether a deployment viewer read data from this wallet lately. No outside
   * call: it answers from the last {@link walletRead}.
   */
  readable(walletPubkey: string): Promise<boolean>;
  /**
   * The wallet transfer worker read a wallet. The Spark SDK answers empty
   * pages, not an error, for a wallet that granted no viewer, so only a read
   * that returned data is evidence, and an empty one ends it.
   *
   * @param accountId - Wallet owner, for the log.
   * @param walletPubkey - Lowercase wallet identity key.
   * @param hasData - Whether the read returned any data.
   */
  walletRead(accountId: string, walletPubkey: string, hasData: boolean): void;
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
  /**
   * Follow the wallet of a payment with an undecided transfer: one event
   * stream per wallet, opened again after a break and renewed every five
   * minutes, until the last payment is unwatched or its time has passed. A
   * repeated call for a payment only extends its time and marks it as seen.
   * The wallets followed at once are limited: a seen transfer takes the place
   * of the oldest unseen report when none is free, and the unseen reports of
   * one client get a few places only.
   *
   * @param watch - The payment, its wallet, and what to do on an event.
   * @returns `true` when the stream is already open, so no `onConnected`
   *   follows for this call.
   */
  watch(watch: ShopSparkWatch): boolean;
  /** The payment has no undecided transfer any more. */
  unwatch(walletPubkey: string, paymentId: string): void;
}

/** One payment {@link ShopSpark.watch} follows. */
export interface ShopSparkWatch {
  accountId: string;
  walletPubkey: string;
  paymentId: string;
  /** The payment is followed until then. */
  untilMs: number;
  /** Whether the api saw one of its transfers at the source, not only a report of it. */
  seen: boolean;
  /**
   * `clientRateLimitKey` of the client whose report is followed, kept in
   * memory only; those without one, or known from the store only (`null`),
   * count as one client.
   */
  clientKey: string | null;
  /** The stream opened: read what may have been missed. */
  onConnected: () => void;
  /** A transfer to the wallet became final. */
  onTransfer: (transferId: string) => void;
}

/** Collaborators of {@link viewerShopSpark}. */
export interface ViewerShopSparkDeps {
  /** The current deployment viewer. */
  viewer: SparkViewer;
  /** The reader that chooses a viewer per wallet while retired viewers exist, or a viewer. */
  previousWalletViewer?: SparkViewer | PreviousWalletReader | undefined;
  /** Clock in epoch milliseconds. */
  now: () => number;
}

/** Spark for an api without a viewer: never offered, never read. */
export const NO_SHOP_SPARK: ShopSpark = {
  readable: () => Promise.resolve(false),
  walletRead: () => undefined,
  find: () => Promise.resolve({ kind: 'unavailable' }),
  findAll: (_walletPubkey, transferIds) =>
    Promise.resolve(
      new Map<string, ShopSparkLookup>(transferIds.map((id) => [id, { kind: 'unavailable' }])),
    ),
  watch: () => false,
  unwatch: () => undefined,
};

/** The event stream of one wallet. */
interface WalletStream {
  /** Wallet owner, for the log. */
  accountId: string;
  /** The client whose report opened it. */
  clientKey: string | null;
  /** The payments it serves, by payment id. */
  payments: Map<string, ShopSparkWatch>;
  connected: boolean;
  /** Its last run was ended for want of a first heartbeat; the next one may do without. */
  isHeartbeatOptional: boolean;
  /** End the running stream, or the pause before the next one; set as soon as it runs. */
  stop?: () => void;
}

/**
 * The event streams of {@link ShopSpark.watch}.
 *
 * @param now - Clock in epoch milliseconds.
 * @param viewerOf - Chooses the viewer that reads a wallet.
 * @param onDenied - The operator refused the viewer: its grant ended.
 * @returns `watch` and `unwatch`.
 */
function walletStreams(
  now: () => number,
  viewerOf: (sparkAddress: string, walletPubkey: string) => Promise<SparkViewer | null>,
  onDenied: (accountId: string, walletPubkey: string) => void,
): Pick<ShopSpark, 'watch' | 'unwatch'> {
  const streams = new Map<string, WalletStream>();
  /** Whether this operator sent a heartbeat; its source makes them a setting that is off by default. */
  let sendsHeartbeats = false;
  /** One stream until it breaks, is renewed, or is stopped; `true` when it broke. */
  const follow = async (walletPubkey: string, stream: WalletStream): Promise<boolean> => {
    const end = new AbortController();
    const ended = new Promise<false>((resolve) => {
      end.signal.addEventListener('abort', () => resolve(false));
    });
    stream.stop = () => end.abort();
    const renewal = setTimeout(stream.stop, WATCH_RENEW_MS);
    let silence: ReturnType<typeof setTimeout> | undefined;
    let fail: (error: Error) => void;
    const silent = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    /** Start the time limit for the next sign of life anew. */
    const expectWithin = (onSilence: () => void): void => {
      clearTimeout(silence);
      silence = setTimeout(onSilence, WATCH_SILENT_MS);
    };
    expectWithin(() => fail(new Error('The Spark event stream did not open')));
    const read = async (): Promise<true> => {
      const viewer = await viewerOf(encodeSparkAddress(walletPubkey), walletPubkey);
      if (viewer?.watchTransfers === undefined) {
        throw new Error('No Spark viewer follows this wallet');
      }
      await viewer.watchTransfers({
        walletPubkey,
        signal: end.signal,
        onEvent: (event) => {
          if (end.signal.aborted) {
            return;
          }
          const payments = [...stream.payments.values()];
          if (event.kind === 'heartbeat') {
            sendsHeartbeats = true;
            stream.isHeartbeatOptional = false;
            expectWithin(() => fail(new Error('The Spark event stream fell silent')));
          } else if (event.kind === 'connected') {
            expectWithin(() => {
              // An operator may send none, or stop sending them: one new
              // attempt tells a stream that hangs from such an operator.
              if (sendsHeartbeats && !stream.isHeartbeatOptional) {
                stream.isHeartbeatOptional = true;
                fail(new Error('The Spark event stream sent no heartbeat'));
              }
            });
            stream.connected = true;
            payments.forEach((payment) => payment.onConnected());
          } else {
            // One of them is enough: it looks the transfer up by its ID alone.
            payments[0]!.onTransfer(event.transferId);
          }
        },
      });
      return true;
    };
    let broke = true;
    try {
      broke = await Promise.race([ended, silent, read()]);
    } catch (error) {
      const denied = (error as { code?: unknown } | null)?.code === GRPC_PERMISSION_DENIED;
      logEvent('shop.spark.watch_failed', { ...errorLogFields(error), denied });
      if (denied) {
        onDenied(stream.accountId, walletPubkey);
      }
    }
    clearTimeout(renewal);
    clearTimeout(silence);
    end.abort();
    stream.connected = false;
    return broke;
  };
  const run = async (walletPubkey: string, stream: WalletStream): Promise<void> => {
    let breaks = 0;
    for (;;) {
      for (const [paymentId, payment] of stream.payments) {
        if (payment.untilMs <= now()) {
          stream.payments.delete(paymentId);
        }
      }
      if (stream.payments.size === 0) {
        // A stream that lost its place may have a successor already.
        if (streams.get(walletPubkey) === stream) {
          streams.delete(walletPubkey);
        }
        return;
      }
      const startMs = now();
      if (await follow(walletPubkey, stream)) {
        breaks = now() - startMs >= WATCH_STABLE_MS ? 1 : breaks + 1;
        await new Promise<void>((resolve) => {
          const pause = setTimeout(resolve, Math.min(WATCH_MAX_PAUSE_MS, 500 * 2 ** breaks));
          stream.stop = () => {
            clearTimeout(pause);
            resolve();
          };
        });
      }
    }
  };
  /** Whether a new wallet may be followed; a seen transfer ends the oldest unseen report for it. */
  const takePlace = (watch: ShopSparkWatch): boolean => {
    const unseen = [...streams].filter(([, stream]) =>
      [...stream.payments.values()].every((payment) => !payment.seen),
    );
    if (!watch.seen) {
      const own = unseen.filter(([, stream]) => stream.clientKey === watch.clientKey);
      return streams.size < WATCH_MAX_WALLETS && own.length < WATCH_MAX_UNSEEN_PER_CLIENT;
    }
    if (streams.size < WATCH_MAX_WALLETS) {
      return true;
    }
    const [oldest] = unseen;
    if (oldest === undefined) {
      return false;
    }
    const [walletPubkey, stream] = oldest;
    streams.delete(walletPubkey);
    stream.payments.clear();
    stream.stop!();
    return true;
  };
  return {
    watch: (watch) => {
      const { walletPubkey, paymentId } = watch;
      const known = streams.get(walletPubkey);
      if (known !== undefined) {
        const before = known.payments.get(paymentId);
        known.payments.set(paymentId, {
          ...watch,
          untilMs: Math.max(watch.untilMs, before?.untilMs ?? 0),
          seen: watch.seen || before?.seen === true,
        });
        return known.connected;
      }
      if (!takePlace(watch)) {
        logEvent(watch.seen ? 'shop.defect.spark_watch_full' : 'shop.spark.watch_refused', {
          paymentId,
        });
        return false;
      }
      const stream: WalletStream = {
        accountId: watch.accountId,
        clientKey: watch.clientKey,
        payments: new Map([[paymentId, watch]]),
        connected: false,
        isHeartbeatOptional: false,
      };
      streams.set(walletPubkey, stream);
      void run(walletPubkey, stream);
      return false;
    },
    unwatch: (walletPubkey, paymentId) => {
      const stream = streams.get(walletPubkey);
      if (stream?.payments.delete(paymentId) === true && stream.payments.size === 0) {
        stream.stop!();
      }
    },
  };
}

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
 * @param deps - Viewer, per-wallet reader, and clock.
 * @returns The Spark reader of the shop payment.
 */
export function viewerShopSpark(deps: ViewerShopSparkDeps): ShopSpark {
  /** When a read last returned data, by wallet key. */
  const lastData = new Map<string, number>();
  const walletRead: ShopSpark['walletRead'] = (accountId, walletPubkey, hasData) => {
    if (hasData) {
      lastData.set(walletPubkey, deps.now());
    } else if (lastData.delete(walletPubkey)) {
      // The wallet had data and shows none: its viewer grant ended.
      logEvent('shop.alert.spark_unreadable', { accountId });
    }
  };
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
                  sparkInvoice: row.sparkInvoice,
                  amountSats: row.amountSats,
                  createdAt: row.transferCreatedAt,
                  state: sparkTransferState(raw),
                  expiresAt: (raw.expiryTime?.getTime() ?? 0) > 0 ? raw.expiryTime! : null,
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
    ...walletStreams(deps.now, viewerOf, (accountId, walletPubkey) =>
      walletRead(accountId, walletPubkey, false),
    ),
    readable: (walletPubkey) =>
      Promise.resolve(deps.now() - (lastData.get(walletPubkey) ?? -Infinity) < EVIDENCE_MAX_AGE_MS),
    walletRead,
    find: async (walletPubkey, transferId, createdAfter, deadlineMs) =>
      (await findAll(walletPubkey, [transferId], createdAfter, deadlineMs)).get(transferId)!,
    findAll,
  };
}
