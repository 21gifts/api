/**
 * Event subscriptions of one EVM chain (`eth_subscribe` over WebSocket) for
 * the shop stablecoin payment (`docs/shop-stablecoin-payment.md`, EVM events).
 *
 * One socket carries every subscription of its chain. It is open only while
 * something is subscribed, opens again after a break, and subscribes
 * everything again then. A node repeats no missed event, so each confirmed
 * subscription is told to the owner, who reads what may have been missed. The
 * URL may hold a provider key and is never logged.
 */

import { logEvent } from '@/lib/log';
import type { WebSocketFactory, WebSocketLike } from '@/lib/nostr/publish';

/** A socket has to open within this time. */
const OPEN_TIMEOUT_MS = 10_000;
/** An open socket is asked for a sign of life this often; it may leave out none. */
const LIFE_CHECK_MS = 15_000;
/** A connection that held this long counts as good: the pauses start small again. */
const STABLE_MS = 30_000;
/** Longest pause before a broken connection is opened again (the first one is 1 s). */
const MAX_PAUSE_MS = 60_000;

/** Collaborators and callbacks of an {@link EvmStream}. */
export interface EvmStreamDeps {
  /** EVM chain id, for the log. */
  chainId: number;
  /** WebSocket endpoint (secret; never logged). */
  url: string;
  createSocket: WebSocketFactory;
  /** Clock in epoch milliseconds. */
  now: () => number;
  /** The node confirmed a subscription: from now on its events arrive. */
  onSubscribed: (key: string) => void;
  /** One event of a subscription, as the node sent it. */
  onEvent: (key: string, event: unknown) => void;
}

/** One socket and what was asked on it. */
interface Connection {
  socket: WebSocketLike;
  isOpen: boolean;
  openedMs: number;
  /** Whether anything arrived since the last life check. */
  isAlive: boolean;
  nextId: number;
  /** Subscription requests without an answer: request id to key. */
  asked: Map<number, string>;
  /** Confirmed subscriptions: the node's id to key. */
  confirmed: Map<string, string>;
  timer: ReturnType<typeof setTimeout>;
}

/** Narrow `value` to a plain object. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** The subscriptions of one chain. */
export class EvmStream {
  readonly #deps: EvmStreamDeps;
  /** Parameters of `eth_subscribe` by key. */
  readonly #wanted = new Map<string, readonly unknown[]>();
  #connection: Connection | null = null;
  #pause: ReturnType<typeof setTimeout> | undefined;
  #breaks = 0;

  /**
   * Create a stream; it connects with the first subscription.
   *
   * @param deps - Endpoint, socket factory, clock, and callbacks.
   */
  constructor(deps: EvmStreamDeps) {
    this.#deps = deps;
  }

  /**
   * Subscribe until {@link unsubscribe}; a key that is subscribed stays as it is.
   *
   * @param key - The owner's name of the subscription.
   * @param params - Parameters of `eth_subscribe`.
   */
  subscribe(key: string, params: readonly unknown[]): void {
    if (this.#wanted.has(key)) {
      return;
    }
    this.#wanted.set(key, params);
    if (this.#connection?.isOpen === true) {
      this.#ask(this.#connection, key, params);
    } else if (this.#connection === null && this.#pause === undefined) {
      this.#connect();
    }
  }

  /**
   * End a subscription; the last one closes the socket.
   *
   * @param key - The key of {@link subscribe}.
   */
  unsubscribe(key: string): void {
    if (!this.#wanted.delete(key)) {
      return;
    }
    if (this.#wanted.size === 0) {
      this.close();
      return;
    }
    const connection = this.#connection;
    for (const [id, name] of connection?.confirmed ?? []) {
      if (name === key) {
        this.#forget(connection!, id);
      }
    }
  }

  /** End every subscription and close the socket. */
  close(): void {
    this.#wanted.clear();
    clearTimeout(this.#pause);
    this.#pause = undefined;
    this.#breaks = 0;
    this.#drop();
  }

  /** Open the socket and subscribe everything on it. */
  #connect(): void {
    this.#pause = undefined;
    let socket: WebSocketLike;
    try {
      socket = this.#deps.createSocket(this.#deps.url);
    } catch {
      this.#again('open');
      return;
    }
    const connection: Connection = {
      socket,
      isOpen: false,
      openedMs: this.#deps.now(),
      isAlive: true,
      nextId: 1,
      asked: new Map(),
      confirmed: new Map(),
      timer: setTimeout(() => this.#fail(connection, 'open'), OPEN_TIMEOUT_MS),
    };
    this.#connection = connection;
    socket.addEventListener('open', () => {
      if (this.#connection !== connection) {
        return;
      }
      connection.isOpen = true;
      this.#checkLife(connection);
      for (const [key, params] of this.#wanted) {
        this.#ask(connection, key, params);
      }
    });
    socket.addEventListener('message', ({ data }) => this.#receive(connection, data));
    socket.addEventListener('close', () => this.#fail(connection, 'closed'));
    socket.addEventListener('error', () => this.#fail(connection, 'error'));
  }

  /** Ask for a sign of life now, and expect one before the next time. */
  #checkLife(connection: Connection): void {
    clearTimeout(connection.timer);
    connection.timer = setTimeout(() => {
      if (!connection.isAlive) {
        this.#fail(connection, 'silent');
        return;
      }
      connection.isAlive = false;
      this.#send(connection, 'eth_chainId', []);
      this.#checkLife(connection);
    }, LIFE_CHECK_MS);
  }

  /** Send a request and return its id. */
  #send(connection: Connection, method: string, params: readonly unknown[]): number {
    const id = connection.nextId;
    connection.nextId += 1;
    try {
      connection.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    } catch {
      this.#fail(connection, 'error');
    }
    return id;
  }

  /** Request one subscription. */
  #ask(connection: Connection, key: string, params: readonly unknown[]): void {
    connection.asked.set(this.#send(connection, 'eth_subscribe', params), key);
  }

  /** End one confirmed subscription at the node. */
  #forget(connection: Connection, id: string): void {
    connection.confirmed.delete(id);
    this.#send(connection, 'eth_unsubscribe', [id]);
  }

  /** Take one message: an answer to a request, or an event. */
  #receive(connection: Connection, data: unknown): void {
    if (this.#connection !== connection) {
      return;
    }
    connection.isAlive = true;
    let message: Record<string, unknown>;
    try {
      message = asRecord(JSON.parse(String(data)));
    } catch {
      return;
    }
    const params = asRecord(message['params']);
    const event = connection.confirmed.get(String(params['subscription']));
    if (event !== undefined) {
      this.#deps.onEvent(event, params['result']);
      return;
    }
    const id = Number(message['id']);
    const key = connection.asked.get(id);
    if (key === undefined) {
      return;
    }
    connection.asked.delete(id);
    const subscription = message['result'];
    if (typeof subscription !== 'string') {
      this.#fail(connection, 'refused');
      return;
    }
    const isDouble = [...connection.confirmed.values()].includes(key);
    connection.confirmed.set(subscription, key);
    if (isDouble || !this.#wanted.has(key)) {
      // It was ended, and maybe asked for again, before the node answered.
      this.#forget(connection, subscription);
      return;
    }
    this.#deps.onSubscribed(key);
  }

  /** A connection broke: close it and open the next one after a pause. */
  #fail(connection: Connection, reason: string): void {
    if (this.#connection !== connection) {
      return;
    }
    if (connection.isOpen && this.#deps.now() - connection.openedMs >= STABLE_MS) {
      this.#breaks = 0;
    }
    this.#drop();
    this.#again(reason);
  }

  /** Plan the next connection. */
  #again(reason: string): void {
    logEvent('shop.evm.stream_failed', { chainId: this.#deps.chainId, reason });
    this.#breaks += 1;
    const pauseMs = Math.min(MAX_PAUSE_MS, 500 * 2 ** this.#breaks);
    this.#pause = setTimeout(() => this.#connect(), pauseMs);
  }

  /** Close the running socket, if any. */
  #drop(): void {
    const connection = this.#connection;
    if (connection === null) {
      return;
    }
    this.#connection = null;
    clearTimeout(connection.timer);
    try {
      connection.socket.close();
    } catch {
      // The socket is gone already.
    }
  }
}
