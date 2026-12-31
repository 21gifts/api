/**
 * In-process signal of shop payment changes. The shop payment store raises it
 * after the commit of every transaction that opened or changed a payment, with
 * the payment's id and its account's id. A held request subscribes before it
 * reads, so a change between its read and its wait still wakes it.
 */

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

/** Subscribers of shop payment changes in this process. */
export class ShopSignal {
  readonly #listeners = new Map<string, Set<() => void>>();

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
    for (const key of keys) {
      for (const listener of [...(this.#listeners.get(key) ?? [])]) {
        listener();
      }
    }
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
