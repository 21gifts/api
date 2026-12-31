/**
 * In-process per-client-IP sliding-window rate limiter.
 *
 * Single-process only — two containers during deploy can double the cap.
 * Buckets whose timestamps have all expired are removed at most once per
 * {@link IP_RATE_WINDOW_MS}, so the map stays bounded. Requests without a known
 * client (`key === null`) share one bucket and are limited like one client.
 */

/** Sliding window of every {@link IpRateLimiter}, in milliseconds. */
export const IP_RATE_WINDOW_MS = 60_000;

/**
 * In-process rate limiter keyed by client address or account.
 */
export class IpRateLimiter {
  readonly #limit: number;
  readonly #byKey = new Map<string | null, number[]>();
  #lastSweepAt: number | null = null;

  /**
   * @param limit - Maximum allowed hits per key inside {@link IP_RATE_WINDOW_MS}.
   */
  constructor(limit: number) {
    this.#limit = limit;
  }

  /**
   * Check and record one request. `true` = allowed; `false` = over the limit
   * (not recorded).
   *
   * @param key - What is counted: the client's key (`clientRateLimitKey`) or an
   *   account id. `null` when the client is unknown; all of those share one bucket.
   * @param nowMs - Current time (epoch ms).
   * @returns Whether the request is within the limit.
   */
  allow(key: string | null, nowMs: number): boolean {
    if (this.#lastSweepAt === null || nowMs - this.#lastSweepAt >= IP_RATE_WINDOW_MS) {
      this.#lastSweepAt = nowMs;
      for (const [seen, bucket] of this.#byKey) {
        const kept = bucket.filter((t) => nowMs - t < IP_RATE_WINDOW_MS);
        if (kept.length === 0) {
          this.#byKey.delete(seen);
        } else {
          this.#byKey.set(seen, kept);
        }
      }
    }
    const existing = this.#byKey.get(key);
    const windowed =
      existing === undefined ? [] : existing.filter((t) => nowMs - t < IP_RATE_WINDOW_MS);
    if (windowed.length >= this.#limit) {
      this.#byKey.set(key, windowed);
      return false;
    }
    windowed.push(nowMs);
    this.#byKey.set(key, windowed);
    return true;
  }
}
