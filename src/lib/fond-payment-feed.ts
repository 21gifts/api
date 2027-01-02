/**
 * Event path of the public Fond page: who tells it that a payment or the price
 * changed, and the open connections that carry the news to the app.
 *
 * The api runs as one process, so the feed is in process. During a deploy the
 * connections of the old process end; the app opens a new one and reads the
 * list again, so nothing that happened in between is lost.
 */

import { canSignFondPayouts } from '@/lib/auth/roles';
import type { Account, AuthStore } from '@/lib/auth/store';
import type { FxSpotQuote } from '@/lib/fx-spot';
import { logEvent } from '@/lib/log';
import type { ObservedPaymentStore } from '@/lib/wallet-transfer-store';

/** Pause between two comment lines that keep an idle connection open, below the 10 s idle limit of the server. */
export const FOND_EVENTS_KEEPALIVE_MS = 5_000;

/** Open connections the feed serves at the same time. */
export const FOND_EVENTS_MAX_CONNECTIONS = 1_000;

/** Unread chunks after which a connection that no longer reads is closed. */
const MAX_UNREAD_CHUNKS = 100;

/** Hears of a new price of 1 BTC, or with `null` that the payment list changed. */
type FeedListener = (quote: FxSpotQuote | null) => void;

/**
 * Tells every open connection that the public Fond payment list changed, or
 * what 1 BTC costs now: the page shows its amounts at that price.
 */
export class FondPaymentFeed {
  readonly #listeners = new Set<FeedListener>();

  /** Number of open connections. */
  get size(): number {
    return this.#listeners.size;
  }

  /**
   * Hear of every later change.
   *
   * @param listener - Called once per change: with the quote for a new price, with `null` for the list.
   * @returns Ends the subscription.
   */
  subscribe(listener: FeedListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Tell every open connection that the list changed. */
  publish(): void {
    this.#tell(null);
  }

  /**
   * Tell every open connection the new price.
   *
   * @param quote - Quote the price worker stored.
   */
  publishPrice(quote: FxSpotQuote): void {
    this.#tell(quote);
  }

  #tell(quote: FxSpotQuote | null): void {
    for (const listener of [...this.#listeners]) {
      listener(quote);
    }
  }
}

/** The event that carries a price; its data is the body of `GET /fx/spot`. */
function priceEvent({ asOf, source, rates }: FxSpotQuote): string {
  return `event: price\ndata: ${JSON.stringify({ asOf, source, rates })}\n\n`;
}

/** What the writers of Fond payments need to tell the feed. */
export interface FondPaymentEventDeps {
  /** Feed of the open connections. */
  feed: FondPaymentFeed;
  /** Finds the Fond account by its username. */
  authStore: Pick<AuthStore, 'getAccountByUsername'>;
  /** `FOND_USERNAME`. */
  fondUsername: string;
}

/**
 * Wallet key whose payments the server can compare with the source.
 *
 * @param account - Fond account.
 * @returns The verified current key, or `null`.
 */
export function comparableWallet(
  account: Pick<Account, 'sparkPubkey' | 'sparkPubkeyVerifiedAt'>,
): string | null {
  return typeof account.sparkPubkeyVerifiedAt === 'number' ? (account.sparkPubkey ?? null) : null;
}

/** The account the public Fond pages show, or `undefined`. */
async function publicFond(deps: FondPaymentEventDeps): Promise<Account | undefined> {
  const account = await deps.authStore.getAccountByUsername(deps.fondUsername);
  return account !== undefined && canSignFondPayouts(account, deps.fondUsername)
    ? account
    : undefined;
}

/**
 * Publish a payment row a wallet report changed when it is a row of the Fond:
 * the public list shows no other rows. A member's report changes one when
 * pairing names the member on it. The row is stored already, so a failed
 * account lookup publishes too: nobody else would tell the page. Never throws.
 *
 * @param deps - Feed, account lookup, and username.
 * @param accountId - Account of the changed row.
 */
export async function publishWalletReport(
  deps: FondPaymentEventDeps,
  accountId: string,
): Promise<void> {
  try {
    const fond = await publicFond(deps);
    if (accountId !== fond?.id) {
      return;
    }
  } catch {
    logEvent('fond.payments.event_failed');
  }
  deps.feed.publish();
}

/**
 * Publish one transfer a read of the Fond's wallet at the source changed. A
 * periodic pass is only a safety net: every completed payment it finds first,
 * before a report brought it, is a defect of the event path and logs
 * `fond.payments.event_missed`. A failed account lookup publishes too, because
 * the transfer is stored already. Never throws.
 *
 * @param deps - Feed, account lookup, username, and transfer read.
 * @param accountId - Account of the wallet that was read.
 * @param transferId - Transfer the read inserted or updated.
 * @param isPass - `true` for the periodic pass, `false` for a read an event or a visitor asked for.
 */
export async function publishWalletRead(
  deps: FondPaymentEventDeps & { observedPayments: ObservedPaymentStore },
  accountId: string,
  transferId: string,
  isPass: boolean,
): Promise<void> {
  let fond: Account | undefined;
  try {
    fond = await publicFond(deps);
  } catch {
    logEvent('fond.payments.event_failed');
    deps.feed.publish();
    return;
  }
  if (fond === undefined || accountId !== fond.id) {
    return;
  }
  deps.feed.publish();
  try {
    const wallet = comparableWallet(fond);
    if (!isPass || wallet === null) {
      return;
    }
    const unreported = await deps.observedPayments.listObservedPayments(fond.id, wallet, 1, {
      paymentId: transferId,
    });
    if (unreported.length > 0) {
      logEvent('fond.payments.event_missed');
    }
  } catch {
    logEvent('fond.payments.event_failed');
  }
}

/**
 * One open connection of server-sent events.
 *
 * `payments` says that the list changed. `compared` with `{ "ok": boolean }`
 * says that the comparison with the source, started with this connection,
 * ended and the list can be read again; `false` when it could not be made.
 * `price` carries the price of 1 BTC: the stored one when the connection opens,
 * so a new connection brings what was missed, and each new one after that. A
 * stored price that is not newer than one this connection already sent is not
 * sent. A connection that no longer reads is closed, and the app opens a new one.
 *
 * @param feed - Source of the changes.
 * @param compare - Compares the Fond's wallet with the source now.
 * @param latestPrice - Reads the stored price; without one, or when the read fails, none is sent on opening.
 * @returns The body of the answer; cancelling it ends the subscription.
 */
export function fondPaymentEventStream(
  feed: FondPaymentFeed,
  compare: () => Promise<boolean>,
  latestPrice: () => Promise<FxSpotQuote | null>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let connection: ReadableStreamDefaultController<Uint8Array> | undefined;
  const send = (text: string): void => {
    if (connection === undefined) {
      return;
    }
    connection.enqueue(encoder.encode(text));
    // The queue holds one chunk, so the difference is what nobody has read.
    if ((connection.desiredSize as number) < -MAX_UNREAD_CHUNKS) {
      connection.close();
      end();
    }
  };
  /** `asOf` of the newest price a change brought, in epoch ms. */
  let pricedAt = Number.NEGATIVE_INFINITY;
  const unsubscribe = feed.subscribe((quote) => {
    if (quote === null) {
      send('event: payments\ndata: {}\n\n');
      return;
    }
    pricedAt = Math.max(pricedAt, Date.parse(quote.asOf));
    send(priceEvent(quote));
  });
  const keepalive = setInterval(() => send(':\n\n'), FOND_EVENTS_KEEPALIVE_MS);
  function end(): void {
    connection = undefined;
    unsubscribe();
    clearInterval(keepalive);
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      connection = controller;
      send('retry: 1000\n\n');
      void latestPrice().then(
        (quote) => {
          // A change may have brought a newer price while this one was read.
          if (quote !== null && Date.parse(quote.asOf) > pricedAt) {
            send(priceEvent(quote));
          }
        },
        () => logEvent('fx.spot.read_failed'),
      );
      void compare()
        .catch(() => false)
        .then((ok) => send(`event: compared\ndata: ${JSON.stringify({ ok })}\n\n`));
    },
    cancel: end,
  });
}
