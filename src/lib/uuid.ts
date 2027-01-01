/**
 * Shape check for ids from `crypto.randomUUID()` (lowercase
 * eight-four-four-four-twelve), shared by stores and routes that must not
 * hand a malformed id to a Postgres `uuid` cast, and the UUID form of a hash
 * for rows whose id is derived from their source.
 */

/** A UUID in any letter case: eight-four-four-four-twelve hexadecimal characters. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lowercase a value that has the UUID shape.
 *
 * @param value - Candidate id, for example a path or query parameter.
 * @returns The lowercase id, or `null` when the value is not a UUID.
 */
export function normalizeUuid(value: string): string | null {
  return UUID_PATTERN.test(value) ? value.toLowerCase() : null;
}

/**
 * Format a SHA-256 hex digest as a version-5-style UUID.
 *
 * @param hex - 64-character lowercase SHA-256 hex digest.
 * @returns Lowercase UUID string.
 */
export function deterministicUuidFromHex(hex: string): string {
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}
