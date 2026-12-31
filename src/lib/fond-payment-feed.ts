/**
 * Event path of the public Fond payment list: who tells it that a payment
 * changed, and the open connections that carry the news to the app.
 *
 * The api runs as one process, so the feed is in process. During a deploy the
 * connections of the old process end; the app opens a new one and reads the
 * list again, so nothing that happened in between is lost.
 */

import { canSignFondPayouts } from '@/lib/auth/roles';
import type { Account, AuthStore } from '@/lib/auth/store';
import { logEvent } from '@/lib/log';
import type { WalletPaymentRecord } from '@/lib/wallet-store';
import type { ObservedPaymentStore } from '@/lib/wallet-transfer-store';

/** Pause between two comment lines that keep an idle connection open, below the 10 s idle limit of the server. */
export const FOND_EVENTS_KEEPALIVE_MS = 5_000;

/** Open connections the feed serves at the same time. */
export const FOND_EVENTS_MAX_CONNECTIONS = 1_000;

/** Unread chunks after which a connection that no longer reads is closed. */
const MAX_UNREAD_CHUNKS = 100;

/** Newest unreported payments a periodic pass looks its own finds up in. */
const MISSED_EVENT_WINDOW = 100;

/** Tells every open connection that the public Fond payment list changed. */
export class FondPaymentFeed {
  readonly #listeners = new Set<() => void>();

  /** Number of open connections. */
  get size(): number {
    return this.#listeners.size;
  }

  /**
   * Hear of every later change.
   *
   * @param listener - Called once per change.
   * @returns Ends the subscription.
   */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Tell every open connection that the list changed. */
  publish(): void {
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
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
 * Publish a stored wallet report that changes the public list: one of the
 * Fond's own wallet, or one that names the Fond as the other side (it can name
 * the member on the Fond's row). Never throws.
 *
 * @param deps - Feed, account lookup, and username.
 * @param accountId - Reporting account.
 * @param payments - Stored payments of the report.
 */
export async function publishWalletReport(
  deps: FondPaymentEventDeps,
  accountId: string,
  payments: readonly Pick<WalletPaymentRecord, 'counterpartyAccountId'>[],
): Promise<void> {
  if (payments.length === 0) {
    return;
  }
  try {
    const fond = await publicFond(deps);
    if (
      fond !== undefined &&
      (accountId === fond.id || payments.some((row) => row.counterpartyAccountId === fond.id))
    ) {
      deps.feed.publish();
    }
  } catch {
    logEvent('fond.payments.event_failed');
  }
}

/**
 * Publish what a read of the Fond's wallet at the source changed. A periodic
 * pass is only a safety net: a completed payment it finds first, before a
 * report brought it, is a defect of the event path and logs
 * `fond.payments.event_missed`. Never throws.
 *
 * @param deps - Feed, account lookup, username, and transfer read.
 * @param accountId - Account of the wallet that was read.
 * @param transferIds - Transfers the read inserted or updated.
 * @param isPass - `true` for the periodic pass, `false` for a read an event or a visitor asked for.
 */
export async function publishWalletRead(
  deps: FondPaymentEventDeps & { observedPayments: ObservedPaymentStore },
  accountId: string,
  transferIds: readonly string[],
  isPass: boolean,
): Promise<void> {
  try {
    const fond = await publicFond(deps);
    if (fond === undefined || accountId !== fond.id) {
      return;
    }
    deps.feed.publish();
    const wallet = comparableWallet(fond);
    if (!isPass || wallet === null) {
      return;
    }
    const unreported = await deps.observedPayments.listObservedPayments(
      fond.id,
      wallet,
      MISSED_EVENT_WINDOW,
    );
    if (unreported.some((payment) => transferIds.includes(payment.id))) {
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
 * ended and the list can be read again; `false` when it could not be made. A connection that no longer reads
 * is closed, and the app opens a new one.
 *
 * @param feed - Source of the changes.
 * @param compare - Compares the Fond's wallet with the source now.
 * @returns The body of the answer; cancelling it ends the subscription.
 */
export function fondPaymentEventStream(
  feed: FondPaymentFeed,
  compare: () => Promise<boolean>,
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
  const unsubscribe = feed.subscribe(() => send('event: payments\ndata: {}\n\n'));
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
      void compare()
        .catch(() => false)
        .then((ok) => send(`event: compared\ndata: ${JSON.stringify({ ok })}\n\n`));
    },
    cancel: end,
  });
}
