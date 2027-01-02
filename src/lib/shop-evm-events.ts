/**
 * Event path of the shop stablecoin payment
 * (`docs/shop-stablecoin-payment.md`, EVM events). Every change is learned
 * from its source:
 *
 * - a deposit: the chain reports the token transfer to the deposit address of
 *   every offer a payer got (`eth_subscribe` `logs`);
 * - a broadcast transaction that failed: every new block of its chain
 *   (`newHeads`) reads its receipt;
 * - an order: Orchestra's event stream of the order.
 *
 * What to follow comes from the store: its signal names every payment whose
 * offers, proofs, or orders changed, in this container or the other one.
 * Sources repeat nothing, so each new subscription is followed by a read of
 * what may have been missed. The watcher's periodic reads remain only as a
 * safety net and log what they find first as a defect.
 */

import { parseEvmLog } from '@/lib/evm-rpc';
import { EvmStream } from '@/lib/evm-stream';
import { decodeTransferLog, ERC20_TRANSFER_TOPIC } from '@/lib/evm-transfer';
import { errorLogFields, logEvent } from '@/lib/log';
import type { WebSocketFactory } from '@/lib/nostr/publish';
import { ORCHESTRA_FINAL_STATUSES } from '@/lib/orchestra';
import {
  SHOP_ORDER_WATCH_MS,
  SHOP_UNRESOLVED_LIMIT_MS,
  type ShopPayments,
} from '@/lib/shop-payment';
import { followsOrderStatus, type ShopOffer, type ShopProof } from '@/lib/shop-payment-store';
import {
  SHOP_WORKER_CALL_TIMEOUT_MS,
  applyOrderStatus,
  lookUp,
  readOrderStatus,
  readPaymentOrders,
} from '@/lib/shop-payment-worker';
import { closeLookup, readProofReceipt, storeProof, submitProofAttempt } from '@/lib/shop-proof';

/** Key of a chain's `newHeads` subscription; the other keys are offer ids. */
const HEADS = 'heads';
/** A subscription confirmed this soon after the payer got the address can have missed nothing. */
const PROMPT_MS = 2_000;
/** Shortest time between two receipt reads of a chain; some chains have several blocks a second. */
const HEAD_GAP_MS = 1_000;
/** Work that failed is tried again after 1 s, 2 s, 4 s, and so on, this many times. */
const MAX_RETRIES = 6;
/** Longest pause before an order's stream is opened again. */
const MAX_PAUSE_MS = 60_000;
/** An order past its limit is looked at again this much later, until the watcher gave it up. */
const LOOK_AGAIN_MS = 60_000;
/** How far ahead the schedules lie of everything that is still followed. */
const SCHEDULED_MS = 7 * 24 * 60 * 60_000;
/** Most rows of each kind read at the start. */
const RESYNC_ROWS = 10_000;

/** What is followed for one payment. */
interface Followed {
  /** Broadcast transactions without a receipt. */
  waiting: ShopProof[];
  /** Looks again when the first of them is no longer followed. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Hash of a raw log's transaction, lowercase, or `null`. */
function logTxHash(raw: unknown): string | null {
  const hash = (raw as { transactionHash?: unknown }).transactionHash;
  return typeof hash === 'string' && /^0x[0-9a-f]{64}$/i.test(hash) ? hash.toLowerCase() : null;
}

/** Whether an order's further statuses matter. */
function isOrderFollowed(proof: ShopProof): boolean {
  return (
    followsOrderStatus(proof) &&
    (proof.orderStatus === null || !ORCHESTRA_FINAL_STATUSES.has(proof.orderStatus))
  );
}

/** The running event path of one container. */
class ShopEvmEvents {
  readonly #shop: ShopPayments;
  readonly #createSocket: WebSocketFactory;
  readonly #streams = new Map<number, EvmStream>();
  /** What is followed besides offers and orders, by payment. */
  readonly #followed = new Map<string, Followed>();
  /** Offers whose deposit address is subscribed, by id. */
  readonly #offers = new Map<string, { paymentId: string; offer: ShopOffer }>();
  /** Followed orders by id. */
  readonly #orders = new Map<string, { paymentId: string; stop: AbortController }>();
  /** Running work by key; `true` when it has to run once more. */
  readonly #running = new Map<string, boolean>();
  readonly #stop = new AbortController();

  constructor(shop: ShopPayments, createSocket: WebSocketFactory) {
    this.#shop = shop;
    this.#createSocket = createSocket;
    // Listen first: a change during the first read is not missed.
    const unlisten = shop.store.signal.listen((keys) => {
      if (keys === null) {
        this.#resync();
      } else {
        keys.forEach((key) => this.#refresh(key));
      }
    });
    this.#stop.signal.addEventListener('abort', unlisten);
    this.#resync();
  }

  /** Close every stream and end all work. */
  stop(): void {
    this.#stop.abort();
    this.#streams.forEach((stream) => stream.close());
    this.#followed.forEach(({ timer }) => clearTimeout(timer));
    this.#orders.forEach(({ stop }) => stop.abort());
  }

  /** Wait, or until the end. */
  #pause(ms: number, until: AbortSignal = this.#stop.signal): Promise<void> {
    return new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        until.removeEventListener('abort', end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      until.addEventListener('abort', end);
      if (until.aborted) {
        end();
      }
    });
  }

  /**
   * Run work once at a time per key; asked for while it runs, it runs once
   * more. Work that fails is tried again.
   */
  #run(key: string, work: () => Promise<void>): void {
    if (this.#running.has(key)) {
      this.#running.set(key, true);
      return;
    }
    const loop = async (): Promise<void> => {
      let retries = 0;
      do {
        this.#running.set(key, false);
        try {
          await work();
          retries = 0;
        } catch (error) {
          logEvent('shop.evm.event_failed', errorLogFields(error));
          if (retries < MAX_RETRIES) {
            this.#running.set(key, true);
            await this.#pause(1_000 * 2 ** retries);
            retries += 1;
          }
        }
      } while (this.#running.get(key) === true && !this.#stop.signal.aborted);
      this.#running.delete(key);
    };
    void loop();
  }

  /** Look again at every payment that may still have something to follow. */
  #resync(): void {
    this.#run('resync', async () => {
      const until = this.#shop.deps.now() + SCHEDULED_MS;
      const ids = await this.#shop.store.transaction(async (tx) => {
        const payments = await tx.duePayments('history', until, RESYNC_ROWS);
        const orders = await tx.dueProofs('status', until, RESYNC_ROWS);
        const receipts = await tx.dueProofs('receipt', until, RESYNC_ROWS);
        return new Set([
          ...this.#followed.keys(),
          ...payments.map((payment) => payment.id),
          ...[...orders, ...receipts].map((proof) => proof.paymentId),
        ]);
      });
      ids.forEach((id) => this.#refresh(id));
    });
  }

  /** Bring what is followed for a payment in line with the store. */
  #refresh(paymentId: string): void {
    this.#run(`refresh:${paymentId}`, () => this.#follow(paymentId));
  }

  async #follow(paymentId: string): Promise<void> {
    const { offers, proofs } = await this.#shop.store.transaction(async (tx) => {
      const sets = [...(await tx.quotesOf(paymentId)), ...(await tx.detailsOf(paymentId))];
      const found: ShopOffer[] = [];
      for (const set of sets) {
        found.push(...(await tx.offersOf(set.id)));
      }
      return { offers: found, proofs: await tx.proofsOf(paymentId) };
    });
    if (this.#stop.signal.aborted) {
      return;
    }
    const nowMs = this.#shop.deps.now();
    const ends: number[] = [];
    const wanted = new Map<string, ShopOffer>();
    for (const offer of offers) {
      const end = offer.expiresAt.getTime() + SHOP_ORDER_WATCH_MS;
      if (offer.detailIssuedAt !== null && end > nowMs) {
        wanted.set(offer.id, offer);
        ends.push(end);
      }
    }
    clearTimeout(this.#followed.get(paymentId)?.timer);
    const followed: Followed = {
      waiting: proofs.filter(
        (proof) =>
          wanted.has(proof.offerId) &&
          proof.sentAt !== null &&
          proof.logIndex === null &&
          proof.nextReceiptAt !== null &&
          proof.result === null &&
          proof.providerOrder === null,
      ),
      timer: undefined,
    };
    const orderIds = new Set<string>();
    for (const proof of proofs.filter(isOrderFollowed)) {
      const foundMs = (proof.orderFoundAt ?? proof.createdAt).getTime();
      // The watcher gives an order up after this time.
      ends.push(Math.max(foundMs + SHOP_UNRESOLVED_LIMIT_MS, nowMs) + LOOK_AGAIN_MS);
      orderIds.add(proof.providerOrder!);
      this.#followOrder(paymentId, proof.providerOrder!);
    }
    for (const [orderId, order] of this.#orders) {
      if (order.paymentId === paymentId && !orderIds.has(orderId)) {
        order.stop.abort();
      }
    }
    for (const [offerId, { paymentId: owner, offer }] of this.#offers) {
      if (owner === paymentId && !wanted.has(offerId)) {
        this.#offers.delete(offerId);
        this.#stream(offer.chainId)?.unsubscribe(offerId);
      }
    }
    if (ends.length === 0) {
      this.#followed.delete(paymentId);
    } else {
      followed.timer = setTimeout(() => this.#refresh(paymentId), Math.min(...ends) - nowMs);
      this.#followed.set(paymentId, followed);
    }
    for (const offer of wanted.values()) {
      this.#offers.set(offer.id, { paymentId, offer });
      const address = `0x${offer.depositAddress.slice(2).padStart(64, '0')}`;
      this.#stream(offer.chainId)?.subscribe(offer.id, [
        'logs',
        { address: offer.tokenAddress, topics: [ERC20_TRANSFER_TOPIC, null, address] },
      ]);
    }
    for (const [chainId, stream] of this.#streams) {
      if (this.#waitingOn(chainId).length > 0) {
        stream.subscribe(HEADS, ['newHeads']);
      } else {
        stream.unsubscribe(HEADS);
      }
    }
  }

  /** The stream of a chain, or `undefined` for a chain without an endpoint. */
  #stream(chainId: number): EvmStream | undefined {
    const config = this.#shop.deps.config;
    const url =
      config?.evmWs?.get(chainId) ?? config?.evmRpc.get(chainId)?.replace(/^https:/i, 'wss:');
    let stream = this.#streams.get(chainId);
    if (stream === undefined && url !== undefined) {
      stream = new EvmStream({
        chainId,
        url,
        createSocket: this.#createSocket,
        now: this.#shop.deps.now,
        onSubscribed: (key) => this.#subscribed(chainId, key),
        onEvent: (key, event) => {
          if (key === HEADS) {
            this.#newBlock(chainId);
          } else {
            this.#transfer(key, event);
          }
        },
      });
      this.#streams.set(chainId, stream);
    }
    return stream;
  }

  /** Events arrive from now on: read what came before. */
  #subscribed(chainId: number, key: string): void {
    if (key === HEADS) {
      this.#newBlock(chainId);
      return;
    }
    // Only a followed offer is subscribed, and only an issued one is followed.
    const { paymentId, offer } = this.#offers.get(key)!;
    if (this.#shop.deps.now() - offer.detailIssuedAt!.getTime() > PROMPT_MS) {
      this.#run(`catch:${paymentId}`, () => this.#catchUp(paymentId));
    }
  }

  /** Read the hashes the payer named, the receipts, and the orders of a payment once. */
  async #catchUp(paymentId: string): Promise<void> {
    const { store, now, fetchImpl } = this.#shop.deps;
    const lookups = await store.transaction(async (tx) => {
      const sets = [...(await tx.quotesOf(paymentId)), ...(await tx.detailsOf(paymentId))];
      const ids = new Set(sets.map((set) => set.id));
      const rows = await tx.dueLookups(now() + SCHEDULED_MS, RESYNC_ROWS);
      return rows.filter((row) => ids.has(row.quoteId));
    });
    for (const row of lookups) {
      await lookUp(this.#shop, row, now(), fetchImpl, 'event');
    }
    const isRead = await readPaymentOrders(this.#shop, paymentId, 'event');
    const unlogged = await store.transaction(async (tx) =>
      (await tx.proofsOf(paymentId)).filter(
        (proof) => proof.logIndex === null && proof.nextReceiptAt !== null,
      ),
    );
    await Promise.all(unlogged.map((proof) => this.#receipt(proof)));
    await this.#submitNew(paymentId);
    if (!isRead) {
      throw new Error('orders of the payment not read');
    }
  }

  /** A token transfer to an offer's deposit address. */
  #transfer(offerId: string, raw: unknown): void {
    const { paymentId, offer } = this.#offers.get(offerId)!;
    const log = parseEvmLog(raw);
    const transfer = log === null ? null : decodeTransferLog(log);
    const txHash = log === null ? null : logTxHash(raw);
    if (
      transfer === null ||
      txHash === null ||
      transfer.token !== offer.tokenAddress ||
      transfer.to !== offer.depositAddress ||
      (raw as { removed?: unknown }).removed === true
    ) {
      return;
    }
    this.#run(`transfer:${offerId}:${txHash}:${transfer.logIndex}`, async () => {
      await storeProof(this.#shop, {
        offer,
        paymentId,
        source: 'detected',
        txHash,
        logIndex: transfer.logIndex,
        userOpHash: null,
        rawHex: null,
        transferAmount: transfer.value.toString(),
        order: null,
      });
      await closeLookup(this.#shop, offer.chainId, txHash, offer.quoteId);
      await this.#submitNew(paymentId);
    });
  }

  /** Submit the deposits of a payment that were never submitted. */
  async #submitNew(paymentId: string): Promise<void> {
    const proofs = await this.#shop.store.transaction((tx) => tx.proofsOf(paymentId));
    for (const proof of proofs) {
      if (proof.lastSubmitAt === null) {
        await submitProofAttempt(
          this.#shop,
          proof.id,
          'watcher',
          this.#shop.deps.now() + SHOP_WORKER_CALL_TIMEOUT_MS,
        );
      }
    }
  }

  /** Broadcast transactions of a chain without a receipt. */
  #waitingOn(chainId: number): ShopProof[] {
    return [...this.#followed.values()].flatMap(({ waiting }) =>
      waiting.filter((proof) => proof.chainId === chainId),
    );
  }

  /** A chain has a new block: read the receipts it may have brought. */
  #newBlock(chainId: number): void {
    this.#run(`block:${chainId}`, async () => {
      await Promise.all(
        this.#waitingOn(chainId).map(async (proof) => {
          if (await this.#receipt(proof)) {
            await this.#submitNew(proof.paymentId);
            this.#refresh(proof.paymentId);
          }
        }),
      );
      await this.#pause(HEAD_GAP_MS);
    });
  }

  /** Read one receipt; `true` when nothing is left to read. */
  async #receipt(proof: ShopProof): Promise<boolean> {
    const url = this.#shop.deps.config?.evmRpc.get(proof.chainId);
    if (url === undefined) {
      return false;
    }
    const outcome = await readProofReceipt(this.#shop, proof, url, SHOP_WORKER_CALL_TIMEOUT_MS);
    return outcome !== 'pending' && outcome !== 'error';
  }

  /** Follow an order until it is final; its stream is opened again after a break. */
  #followOrder(paymentId: string, orderId: string): void {
    const { orchestra } = this.#shop.deps;
    if (orchestra === null || this.#orders.has(orderId)) {
      return;
    }
    const stop = new AbortController();
    this.#orders.set(orderId, { paymentId, stop });
    const loop = async (): Promise<void> => {
      let breaks = 0;
      while (!stop.signal.aborted) {
        // One after the other: the status read at the opening is never applied
        // over a later event. What could not be applied ends the stream, so
        // the next opening reads the status again.
        const broken = new AbortController();
        let applied: Promise<void> = Promise.resolve();
        const next = (work: () => Promise<void>): void => {
          applied = applied
            .then(work)
            .then(async () => {
              if ((await this.#orderProof(orderId)) === null) {
                stop.abort();
              }
            })
            .catch((error: unknown) => {
              logEvent('shop.evm.event_failed', errorLogFields(error));
              broken.abort();
            });
        };
        await orchestra.follow(
          orderId,
          {
            opened: () =>
              next(async () => {
                await this.#readOrder(paymentId, orderId);
                breaks = 0;
              }),
            status: (status) => next(() => this.#orderChanged(paymentId, orderId, status)),
          },
          AbortSignal.any([stop.signal, broken.signal]),
          { paymentId, orderId },
        );
        await applied;
        await this.#pause(Math.min(MAX_PAUSE_MS, 1_000 * 2 ** breaks), stop.signal);
        breaks += 1;
      }
      this.#orders.delete(orderId);
    };
    void loop();
  }

  /** The proof that holds an order that is still followed, or `null`. */
  async #orderProof(orderId: string): Promise<ShopProof | null> {
    const [proof] = await this.#shop.store.transaction((tx) =>
      tx.findProofs({ providerOrder: orderId }),
    );
    return proof !== undefined && isOrderFollowed(proof) ? proof : null;
  }

  /** An order's stream named a status. */
  async #orderChanged(paymentId: string, orderId: string, status: string): Promise<void> {
    if (status === 'unfulfilled') {
      // Only the status read names the order that replaced it.
      await this.#readOrder(paymentId, orderId);
      return;
    }
    const proof = await this.#orderProof(orderId);
    if (proof !== null) {
      await applyOrderStatus(this.#shop, proof, orderId, { status, supersededByOperationId: null });
    }
  }

  /** Read an order's status, and the order that replaced it, if any. */
  async #readOrder(paymentId: string, orderId: string): Promise<void> {
    const proof = await this.#orderProof(orderId);
    if (proof === null) {
      return;
    }
    if (!(await readOrderStatus(this.#shop, proof, orderId, 'event'))) {
      throw new Error('order status not read');
    }
    const after = await this.#shop.store.transaction((tx) => tx.getProof(proof.id));
    if (after !== null && after.supersededByOrder !== null) {
      this.#run(`catch:${paymentId}`, () => this.#catchUp(paymentId));
    }
  }
}

/**
 * Start the event path. Without stablecoins in the configuration there is
 * nothing to follow.
 *
 * @param shop - Service.
 * @param createSocket - Opens a WebSocket (default: the runtime's).
 * @returns Stop handle.
 */
export function startShopEvmEvents(
  shop: ShopPayments,
  createSocket: WebSocketFactory = (url) => new WebSocket(url),
): { stop: () => void } {
  if (shop.deps.config === null || shop.deps.orchestra === null) {
    return { stop: () => undefined };
  }
  const events = new ShopEvmEvents(shop, createSocket);
  return { stop: () => events.stop() };
}
