/**
 * The address of a client as the api checked it: what the abuse limits count
 * by and what the request log and the diagnostics record.
 *
 * The transport peer is the only address a client cannot choose. Behind a
 * reverse proxy every request has the proxy's address as its peer, so the
 * `cf-connecting-ip` header is read instead, but only when the peer itself is
 * a trusted proxy. From any other peer the header is ignored.
 */

import type { Context } from 'hono';
import { isIPv4, isIPv6 } from 'node:net';
import { readClientRequestMeta, type ClientRequestMeta } from '@/lib/request-meta';

/**
 * Peers trusted when `TRUSTED_PROXY_CIDRS` is not set: loopback and the
 * private ranges, where a proxy on the same host or container network sits.
 */
const DEFAULT_TRUSTED_PROXY_CIDRS =
  '127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7';

/** Address ranges whose peers may name the client in `cf-connecting-ip`. */
export interface TrustedProxies {
  /** Leading bits of each range, with the bit length of its address family. */
  readonly ranges: readonly { readonly bits: number; readonly prefix: string }[];
}

/** An IP address as its bits and as the text its limiter bucket is named by. */
interface ParsedAddress {
  /** 32 or 128 characters of `0` and `1`. */
  bits: string;
  /** The IPv4 address, or the IPv6 /64 network. */
  bucket: string;
  /** The whole address; an IPv4-mapped IPv6 address as its IPv4 address. */
  text: string;
}

/** Where a request came from, as far as the api can check it. */
interface CheckedOrigin {
  /** The transport peer. */
  peer: ParsedAddress;
  /** Whether the peer is a trusted proxy. */
  trusted: boolean;
  /** The client a trusted proxy named, or `null` without a valid one. */
  named: ParsedAddress | null;
}

/**
 * Parse an IP address. An IPv4-mapped IPv6 address is the IPv4 address.
 *
 * @param value - Address text without a zone id.
 * @returns The parsed address, or `null` when it is none.
 */
function parseAddress(value: string): ParsedAddress | null {
  if (isIPv4(value)) {
    const bits = value
      .split('.')
      .map((octet) => Number(octet).toString(2).padStart(8, '0'))
      .join('');
    return { bits, bucket: value, text: value };
  }
  if (!isIPv6(value)) {
    return null;
  }
  // The URL parser writes every IPv6 spelling in one form: lower-case hex groups, one `::`.
  const [head = '', tail] = new URL(`http://[${value}]/`).hostname.slice(1, -1).split('::');
  const before = head === '' ? [] : head.split(':');
  const after = tail === undefined || tail === '' ? [] : tail.split(':');
  const zeros = Array.from({ length: 8 - before.length - after.length }, () => '0');
  const groups = [...before, ...zeros, ...after];
  const bits = groups.map((group) => parseInt(group, 16).toString(2).padStart(16, '0')).join('');
  if (bits.startsWith(`${'0'.repeat(80)}${'1'.repeat(16)}`)) {
    const mapped = bits.slice(96);
    const octets = [0, 8, 16, 24].map((at) => parseInt(mapped.slice(at, at + 8), 2));
    const ipv4 = octets.join('.');
    return { bits: mapped, bucket: ipv4, text: ipv4 };
  }
  // One subscriber usually holds a whole /64 and can use any address in it.
  return { bits, bucket: `${groups.slice(0, 4).join(':')}::/64`, text: value };
}

/**
 * Resolve the trusted proxies from `TRUSTED_PROXY_CIDRS`.
 *
 * Unset or blank trusts loopback and the private ranges. `none` trusts no
 * peer, so the header is never read. Otherwise the value is a comma-separated
 * list of CIDR ranges that replaces the default.
 *
 * @param env - Process environment.
 * @returns The trusted ranges.
 * @throws Error `Invalid TRUSTED_PROXY_CIDRS` when an entry is no CIDR range,
 *   covers a whole address family (`/0`) or is an IPv4-mapped IPv6 range.
 */
export function resolveTrustedProxies(env: Record<string, string | undefined>): TrustedProxies {
  const configured = env['TRUSTED_PROXY_CIDRS']?.trim() ?? '';
  if (configured === 'none') {
    return { ranges: [] };
  }
  const list = configured === '' ? DEFAULT_TRUSTED_PROXY_CIDRS : configured;
  return {
    ranges: list.split(',').map((entry) => {
      const match = /^([0-9a-fA-F:.]+)\/([1-9]\d{0,2})$/.exec(entry.trim());
      const address = match === null ? null : parseAddress(match[1]!);
      const length = match === null ? 0 : Number(match[2]);
      // `::ffff:10.0.0.0/8` reads as IPv4 10.0.0.0/8 but means an IPv6 prefix.
      const mapped = address?.bits.length === 32 && entry.includes(':');
      if (address === null || mapped || length > address.bits.length) {
        throw new Error('Invalid TRUSTED_PROXY_CIDRS');
      }
      return { bits: address.bits.length, prefix: address.bits.slice(0, length) };
    }),
  };
}

/**
 * The transport peer of a request, or `null` when the server cannot name it.
 *
 * `Bun.serve` hands its server to the app as `c.env`; an in-process request
 * has none. `getConnInfo` of `hono/bun` reads the same, but that module needs
 * the `Bun` global on import, which the unit tests on Node do not have.
 *
 * @param c - Request context.
 */
function readPeer(c: Context): ParsedAddress | null {
  const server = c.env as
    { requestIP?: (request: Request) => { address: string } | null } | undefined;
  const address = server?.requestIP?.(c.req.raw)?.address;
  // A link-local peer may carry a zone id (`fe80::1%eth0`).
  return address === undefined ? null : parseAddress(address.replace(/%.*$/, ''));
}

/**
 * Check where a request came from. Only a trusted proxy names a client.
 *
 * @param c - Request context.
 * @param trustedProxies - Peers whose header is believed.
 * @returns The checked origin, or `null` when the peer is unknown.
 */
function checkOrigin(c: Context, trustedProxies: TrustedProxies): CheckedOrigin | null {
  const peer = readPeer(c);
  if (peer === null) {
    return null;
  }
  const trusted = trustedProxies.ranges.some(
    (range) => range.bits === peer.bits.length && peer.bits.startsWith(range.prefix),
  );
  const claimed = trusted ? readClientRequestMeta(c.req.raw.headers).clientIp : null;
  return { peer, trusted, named: claimed === null ? null : parseAddress(claimed) };
}

/**
 * The key an abuse limit counts this request under.
 *
 * `ip:<address>` is the client a trusted proxy named in `cf-connecting-ip`;
 * `peer:<address>` is the transport peer itself, used when the peer is not a
 * trusted proxy or named no valid client. An IPv6 address counts as its /64.
 *
 * @param c - Request context.
 * @param trustedProxies - Peers whose header is believed.
 * @returns The key, or `null` when the peer is unknown. Every request without
 *   a key shares one bucket of the limiter, and its header is not read.
 */
export function clientRateLimitKey(c: Context, trustedProxies: TrustedProxies): string | null {
  const origin = checkOrigin(c, trustedProxies);
  if (origin === null) {
    return null;
  }
  return origin.named === null ? `peer:${origin.peer.bucket}` : `ip:${origin.named.bucket}`;
}

/**
 * The client metadata the request log and the diagnostics record.
 *
 * Like `readClientRequestMeta`, but `clientIp` is the checked address: the
 * client a trusted proxy names, or the transport peer itself when that is no
 * trusted proxy. It is `null` when a trusted proxy names no valid client,
 * because the proxy's own address says nothing about the client, and when the
 * peer is unknown. The other fields stay what the sender claims.
 *
 * @param c - Request context.
 * @param trustedProxies - Peers whose header is believed.
 * @returns The metadata with the whole address, not its /64.
 */
export function readCheckedRequestMeta(
  c: Context,
  trustedProxies: TrustedProxies,
): ClientRequestMeta {
  const origin = checkOrigin(c, trustedProxies);
  const client = origin?.trusted === false ? origin.peer : origin?.named;
  return { ...readClientRequestMeta(c.req.raw.headers), clientIp: client?.text ?? null };
}
