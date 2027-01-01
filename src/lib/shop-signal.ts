/**
 * Signal of shop payment changes. The shop payment store raises it after the
 * commit of every transaction that opened or changed a payment, with the
 * payment's id and its account's id. A held request subscribes before it
 * reads, so a change between its read and its wait still wakes it.
 *
 * The Postgres store also sends the ids as a database notification on
 * {@link SHOP_CHANGE_CHANNEL}, which Postgres delivers with the commit. Every
 * container listens and hands them to {@link ShopSignal.receive}, so a change
 * made by the other container of a deploy wakes a held request as fast.
 */

/** Postgres notification channel of shop payment changes. */
export const SHOP_CHANGE_CHANNEL = 'shop_payment_changed';

/** Most ids in one notification; Postgres takes payloads below 8000 bytes. */
const IDS_PER_NOTIFICATION = 100;

/** One subscription of a held request. */
export interface ShopSignalSubscription {
  /**
   * Wait until one of the subscribed keys is raised, or `ms` have passed. A
   * key raised since the subscription (or since the last wait returned)
   * answers at once.
   *
   * @param ms - Longest wait in milliseconds; 0 or less only takes a key
   *   that was already raised.
   * @returns `true` when a key was raised, `false` when the time passed.
   */
  wait(ms: number): Promise<boolean>;
  /** End the subscription; a wait that still runs answers `false`. */
  close(): void;
}

/** Subscribers of this process to shop payment changes of every container. */
export class ShopSignal {
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly #everyKey = new Set<(keys: readonly string[] | null) => void>();

  /**
   * Hear of every change of every payment.
   *
   * @param listener - Takes the raised ids, or `null` when changes may have
   *   been missed and everything has to be read again.
   * @returns Ends it.
   */
  listen(listener: (keys: readonly string[] | null) => void): () => void {
    this.#everyKey.add(listener);
    return () => void this.#everyKey.delete(listener);
  }

  /**
   * Subscribe to one key (a payment id or an account id).
   *
   * @param key - The key.
   * @returns The subscription; the caller closes it.
   */
  subscribe(key: string): ShopSignalSubscription {
    let raised = false;
    let wake: ((value: boolean) => void) | null = null;
    const listener = (): void => {
      raised = true;
      wake?.(true);
    };
    const listeners = this.#listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.#listeners.set(key, listeners);
    return {
      wait: async (ms: number): Promise<boolean> => {
        if (!raised && ms > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<boolean>((resolve) => {
            wake = resolve;
            timer = setTimeout(() => resolve(false), ms);
          });
          clearTimeout(timer);
          wake = null;
        }
        const woken = raised;
        raised = false;
        return woken;
      },
      close: (): void => {
        listeners.delete(listener);
        if (listeners.size === 0 && this.#listeners.get(key) === listeners) {
          this.#listeners.delete(key);
        }
        wake?.(false);
      },
    };
  }

  /**
   * Wake every subscriber of the keys.
   *
   * @param keys - Payment ids and account ids of the committed changes.
   */
  raise(keys: Iterable<string>): void {
    const raised = [...keys];
    this.#wake(raised);
    if (raised.length > 0) {
      this.#everyKey.forEach((listener) => listener(raised));
    }
  }

  /** Wake the subscribers of the keys. */
  #wake(keys: readonly string[]): void {
    for (const key of keys) {
      for (const listener of [...(this.#listeners.get(key) ?? [])]) {
        listener();
      }
    }
  }

  /**
   * Notification payloads of the changed ids: ids separated by a space.
   *
   * @param keys - Payment ids and account ids of one transaction.
   * @returns The payloads; none without a changed id.
   */
  static payloads(keys: Iterable<string>): string[] {
    const ids = [...keys];
    const payloads: string[] = [];
    for (let start = 0; start < ids.length; start += IDS_PER_NOTIFICATION) {
      payloads.push(ids.slice(start, start + IDS_PER_NOTIFICATION).join(' '));
    }
    return payloads;
  }

  /**
   * Take a database notification: wake the subscribers of its ids.
   *
   * @param payload - One of the {@link ShopSignal.payloads}.
   */
  receive(payload: string): void {
    this.raise(payload.split(' '));
  }

  /**
   * Wake every subscriber, so that each reads again. The database does not
   * repeat a notification sent while the listening connection was down, so
   * this runs each time it listens again.
   */
  raiseAll(): void {
    this.#wake([...this.#listeners.keys()]);
    this.#everyKey.forEach((listener) => listener(null));
  }

  /**
   * Keys with at least one subscriber (a test reads that nothing leaks).
   *
   * @returns The number of keys.
   */
  get size(): number {
    return this.#listeners.size;
  }
}
