/**
 * Forwarded LNURL routes for the self-hosted LNURL server.
 *
 * Mounted at `/` only when `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve.
 * Every gate is a store lookup (the wallet carries no session of this api).
 * Rate-limited per client address; never logs a query string, body, signature header,
 * comment, or zap request. A BOLT11 minted for a shop at the amount of its
 * open point-of-sale charge is recorded against that charge. The address
 * transfer and the lookup of a pending social recovery's new key are the
 * recovery's own forwards (docs/social-recovery.md).
 */

import { Hono } from 'hono';
import { settleAfterLookup } from '@/lib/auth/recovery';
import type { Account, AuthStore } from '@/lib/auth/store';
import { readCappedText } from '@/lib/capped-body';
import { decodeBolt11 } from '@/lib/bolt11';
import { clientRateLimitKey, type TrustedProxies } from '@/lib/client-address';
import type { LnurlServerConfig } from '@/lib/config';
import { EVENT_STREAM_HEADERS } from '@/lib/fond-payment-feed';
import { IpRateLimiter } from '@/lib/ip-rate-limit';
import { errorLogFields, logEvent } from '@/lib/log';
import type { FetchFn } from '@/lib/lnurlp';
import {
  LNURL_BODY_LIMIT_BYTES,
  LNURL_SERVER_TIMEOUT_MS,
  LNURL_SIGNED_MESSAGE_VALIDITY_SECS,
  LNURL_UNAVAILABLE_ERROR,
  callLnurlServer,
  type LnurlServerResult,
} from '@/lib/lnurl-server';
import { WAIT_SATS_TIMEOUT_MS } from '@/lib/message';
import type { PosCharge } from '@/lib/pos-charge';
import { duplicateInvoiceLogFields, type PosStore } from '@/lib/pos-store';
import {
  lnurlTransferFromMessage,
  lnurlTransferToMessage,
  verifyLnurlDerSignature,
} from '@/lib/recovery-signature';
import { shopError, shopResponse, type ShopPayments } from '@/lib/shop-payment';
import {
  SHOP_EVENTS_MAX_CONNECTIONS,
  SHOP_EVENTS_MAX_CONNECTIONS_PER_CLIENT,
  shopPaymentEventStream,
  type ShopEventSubject,
} from '@/lib/shop-payment-events';
import {
  SHOP_V2_RETRY_SECONDS,
  ShopPaymentsV2,
  isShopV2,
  shopV2Error,
} from '@/lib/shop-payment-v2';
import { handleShopProof } from '@/lib/shop-proof';
import { SHOP_V2_PROOF_RETRY_SECONDS, handleShopProofV2 } from '@/lib/shop-proof-v2';
import { NO_SHOP_SPARK } from '@/lib/shop-spark';
import { claimedSparkDebts } from '@/lib/shop-spark-debts';
import { normalizeSparkPubkey } from '@/lib/spark-pubkey';
import { normalizeUsername } from '@/lib/username';
import { normalizeUuid } from '@/lib/uuid';

/** Collaborators for the forwarded LNURL routes. */
export interface LnurlServerRouteDeps {
  /** Auth store (usernames and wallet keys). */
  auth: AuthStore;
  /** Resolved LNURL server configuration. */
  config: LnurlServerConfig;
  /** Injected `fetch` for the LNURL server. */
  fetchImpl: FetchFn;
  /** Clock in epoch milliseconds. */
  now: () => number;
  /** Peers whose client address header the rate limiters believe. */
  trustedProxies: TrustedProxies;
  /** Point-of-sale charges; a minted BOLT11 at the open charge amount is recorded. */
  posStore: PosStore;
  /** Shop payments in USDT and USDC (callback, proof, and wait routes); omitted → not mounted. */
  shopPayments?: ShopPayments;
  /** OpenCryptoPay v2 over `shopPayments` (default: one that reads no Spark wallet). */
  shopPaymentsV2?: ShopPaymentsV2;
  /** Hold limit of `GET /lnurlp/wait/:payment` (default {@link WAIT_SATS_TIMEOUT_MS}). */
  waitTimeoutMs?: number;
}

/** Stable 404 body when a gate fails or the upstream returns 404. */
const NOT_FOUND = { error: 'Not found' } as const;
/** Stable 503 body when the upstream is unreachable or returns an unexpected status. */
const UNAVAILABLE = { error: LNURL_UNAVAILABLE_ERROR } as const;
/** Stable 429 body when a client exceeds the per-route limit. */
const TOO_MANY = { error: 'Too many requests' } as const;
/** Stable 413 body when the request body exceeds {@link LNURL_BODY_LIMIT_BYTES}. */
const TOO_LARGE = { error: 'Request body is too large' } as const;
/**
 * Stable 409 body when upstream accepted a registration or an address
 * transfer but the account is not confirmed on the new key.
 */
const UNCONFIRMED = { error: 'Wallet registration could not be confirmed' } as const;

/** Route name for diagnostic logs (never a path or query). */
type LnurlServerRouteName = 'register' | 'transfer' | 'recover' | 'metadata' | 'invoice' | 'verify';

/** Body keys of an address transfer that the api reads and forwards (Breez SDK 0.26.0). */
const TRANSFER_KEYS = [
  'username',
  'description',
  'from_pubkey',
  'from_signature',
  'to_signature',
  'timestamp',
] as const;

/** Longest description the LNURL server stores, in Unicode code points. */
const TRANSFER_DESCRIPTION_MAX_CHARS = 255;

/** A parsed address transfer whose fields the api checked. */
interface TransferClaim {
  /** Normalized username. */
  username: string;
  /** Description the new wallet stores with the name. */
  description: string;
  /** Normalized identity key of the current owner (the old wallet). */
  fromPubkey: string;
  /** Current owner's DER signature, hex. */
  fromSignature: string;
  /** New owner's DER signature, hex. */
  toSignature: string;
  /** Unix seconds both signatures cover. */
  timestamp: number;
}

/** Shop route name for diagnostic logs (never a path or query). */
type ShopRouteName = 'callback' | 'proof' | 'wait' | 'status' | 'events';

/**
 * Log a store or service failure on a shop route and answer it with the
 * shared error body, so CORS and `no-store` still apply.
 *
 * @param route - Shop route name.
 * @param error - What was thrown.
 * @param text - Error text of the 503.
 * @returns The 503 response.
 */
function shopRouteFailed(route: ShopRouteName, error: unknown, text: string): Response {
  logEvent('lnurl_server.failed', { route, ...errorLogFields(error) });
  return shopError(503, text);
}

/**
 * Raw query substring of a request URL (`?…` inclusive), or `''`.
 *
 * @param url - Full request URL as seen by Hono.
 */
function rawSearch(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? '' : url.slice(q);
}

/**
 * Respond with an upstream success body, forwarding only allow-listed headers.
 *
 * @param result - Successful {@link callLnurlServer} outcome.
 */
function passthrough(result: Extract<LnurlServerResult, { ok: true }>): Response {
  return new Response(result.body === '' ? null : result.body, {
    status: result.status,
    headers: result.headers,
  });
}

/**
 * Map a {@link callLnurlServer} outcome to an HTTP response.
 *
 * @param result - Upstream call result.
 * @param route - Log field for unreachable / unexpected failures.
 * @param options - Registration passes every upstream 4xx through unchanged.
 */
function mapUpstream(
  result: LnurlServerResult,
  route: LnurlServerRouteName,
  options: { registration?: boolean } = {},
): Response {
  if (!result.ok) {
    if (result.reason === 'segment') {
      return Response.json(NOT_FOUND, { status: 404 });
    }
    logEvent('lnurl_server.unreachable', { route });
    return Response.json(UNAVAILABLE, { status: 503 });
  }
  if (result.status >= 200 && result.status < 300) {
    return passthrough(result);
  }
  if (options.registration === true && result.status >= 400 && result.status < 500) {
    return passthrough(result);
  }
  if (result.status === 404) {
    return Response.json(NOT_FOUND, { status: 404 });
  }
  logEvent('lnurl_server.unreachable', { route });
  return Response.json(UNAVAILABLE, { status: 503 });
}

/**
 * The account's open point-of-sale charge before an invoice is minted, or
 * `null`. A store failure logs `pos.invoice.record_failed` and resolves
 * `null`, so the invoice is still forwarded.
 *
 * @param deps - Route collaborators.
 * @param accountId - Shop account id.
 * @param issuedAtMs - Issue time (epoch ms).
 */
async function pendingCharge(
  deps: LnurlServerRouteDeps,
  accountId: string,
  issuedAtMs: number,
): Promise<PosCharge | null> {
  try {
    return await deps.posStore.currentPending(accountId, issuedAtMs);
  } catch {
    logEvent('pos.invoice.record_failed', { accountId });
    return null;
  }
}

/**
 * Record the BOLT11 in a successful upstream invoice body against the charge
 * that was open before the mint, when its amount is the charge amount.
 *
 * An unparsable body, a BOLT11 that does not decode, or another amount
 * records nothing; a store failure logs `pos.invoice.record_failed` and the
 * invoice is still handed out. When `recordInvoice` returns `other_payment`
 * (another charge or shop payment holds the payment hash), logs
 * `shop.alert.duplicate_invoice` and returns `blocked`, so the route does
 * not hand that BOLT11 out.
 *
 * @param deps - Route collaborators.
 * @param pending - The charge open before the mint.
 * @param issuedAtMs - When that charge was found open (epoch ms).
 * @param body - Upstream response body.
 * @returns `blocked` on `other_payment`, otherwise `ok`.
 */
async function recordPosInvoice(
  deps: LnurlServerRouteDeps,
  pending: PosCharge,
  issuedAtMs: number,
  body: string,
): Promise<'blocked' | 'ok'> {
  let pr: unknown;
  try {
    pr = (JSON.parse(body) as { pr?: unknown } | null)?.pr;
  } catch {
    return 'ok';
  }
  const decoded = typeof pr === 'string' ? decodeBolt11(pr) : null;
  if (decoded === null || decoded.amountMsat !== pending.amountSats * 1000) {
    return 'ok';
  }
  try {
    const recorded = await deps.posStore.recordInvoice(pending.id, decoded.paymentHash, issuedAtMs);
    if (recorded.outcome === 'other_payment') {
      logEvent('shop.alert.duplicate_invoice', duplicateInvoiceLogFields(pending.id, recorded));
      return 'blocked';
    }
  } catch {
    logEvent('pos.invoice.record_failed', { accountId: pending.accountId });
  }
  return 'ok';
}

/**
 * Whether any of `keys` appears more than once in the request query.
 *
 * @param queries - All values per key (`c.req.queries()`).
 * @param keys - Keys to check.
 * @returns `true` when a key is repeated.
 */
function repeatedKey(queries: Record<string, string[]>, keys: readonly string[]): boolean {
  return keys.some((key) => (queries[key] ?? []).length > 1);
}

/**
 * Read and check an address transfer body (`POST /lnurlpay/:pubkey/transfer`).
 *
 * The body must be one JSON object. A key that NFKC-lowercases to a transfer
 * field without being that exact key is refused, so the api and the LNURL
 * server cannot read two different values. The username must be printable
 * ASCII and normalize, the description at most 255 code points, `from_pubkey`
 * a wallet key, both signatures strings, and `timestamp` a safe non-negative
 * integer within {@link LNURL_SIGNED_MESSAGE_VALIDITY_SECS} of `nowMs`.
 *
 * @param text - Raw request body.
 * @param nowMs - Current time (epoch ms).
 * @returns The parsed object (forwarded re-serialized) and its checked fields, or `null`.
 */
function readTransferClaim(
  text: string,
  nowMs: number,
): { parsed: Record<string, unknown>; claim: TransferClaim } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const body = parsed as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    const folded = key.normalize('NFKC').toLowerCase();
    if ((TRANSFER_KEYS as readonly string[]).includes(folded) && key !== folded) {
      return null;
    }
  }
  const {
    username: usernameRaw,
    description,
    from_pubkey: fromRaw,
    from_signature: fromSignature,
    to_signature: toSignature,
    timestamp,
  } = body;
  if (typeof usernameRaw !== 'string' || !/^[\x20-\x7e]*$/.test(usernameRaw)) {
    return null;
  }
  const username = normalizeUsername(usernameRaw);
  const fromPubkey = typeof fromRaw === 'string' ? normalizeSparkPubkey(fromRaw) : null;
  if (
    username === null ||
    typeof description !== 'string' ||
    [...description].length > TRANSFER_DESCRIPTION_MAX_CHARS ||
    fromPubkey === null ||
    typeof fromSignature !== 'string' ||
    typeof toSignature !== 'string' ||
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    Math.abs(Math.floor(nowMs / 1000) - timestamp) > LNURL_SIGNED_MESSAGE_VALIDITY_SECS
  ) {
    return null;
  }
  return {
    parsed: body,
    claim: { username, description, fromPubkey, fromSignature, toSignature, timestamp },
  };
}

/**
 * Whether both wallets signed this transfer for `domain`, as the LNURL server
 * will check: the old key over `transfer-from`, the new key over `transfer-to`.
 *
 * @param domain - Domain the LNURL server resolves from `Host` (lowercase).
 * @param toPubkey - Normalized new key (the path key).
 * @param claim - Checked transfer fields.
 * @returns `true` when both DER signatures verify.
 */
function transferSigned(domain: string, toPubkey: string, claim: TransferClaim): boolean {
  return (
    verifyLnurlDerSignature(
      lnurlTransferFromMessage(domain, claim.username, claim.fromPubkey, toPubkey, claim.timestamp),
      claim.fromPubkey,
      claim.fromSignature,
    ) &&
    verifyLnurlDerSignature(
      lnurlTransferToMessage(
        domain,
        claim.username,
        claim.fromPubkey,
        toPubkey,
        claim.description,
        claim.timestamp,
      ),
      toPubkey,
      claim.toSignature,
    )
  );
}

/**
 * The shop account of a username: a verified wallet and a username that is
 * not `invoice` (the invoice forward keeps that path segment).
 *
 * @param deps - Route collaborators.
 * @param raw - Path parameter.
 * @returns The account and its username, or `null`.
 */
async function shopAccount(
  deps: LnurlServerRouteDeps,
  raw: string,
): Promise<{ account: Account; username: string } | null> {
  const username = normalizeUsername(raw);
  if (username === null || username === 'invoice') {
    return null;
  }
  const account = await deps.auth.getAccountByUsername(username);
  if (account === undefined || typeof account.sparkPubkeyVerifiedAt !== 'number') {
    return null;
  }
  return { account, username };
}

/**
 * What `GET /lnurlp/events/:username` follows: exactly one of `charge` and
 * `payment`, once, with a UUID.
 *
 * @param query - All values per key.
 * @returns The subject with its id in lowercase, or `null`.
 */
function eventSubject(query: Record<string, string[]>): ShopEventSubject | null {
  const named = (['charge', 'payment'] as const).flatMap((kind) =>
    (query[kind] ?? []).map((raw) => ({ kind, id: normalizeUuid(raw) })),
  );
  const [subject] = named;
  return subject === undefined || named.length > 1 || subject.id === null
    ? null
    : { kind: subject.kind, id: subject.id };
}

/**
 * Build the forwarded LNURL route group, plus the shop payment callback,
 * proof, status, wait, and event routes when {@link LnurlServerRouteDeps.shopPayments} is set.
 *
 * The address transfer forwards a claim only for a pending social recovery it
 * admits (`markRecoveryForwarded`) and commits that recovery on the upstream
 * 2xx; the recover lookup also passes a pending recovery's new key and settles
 * a forwarded recovery afterwards (`settleAfterLookup`).
 *
 * @param deps - Auth store, LNURL config, fetch, clock, trusted proxies, POS
 *   store, and the optional shop payment service.
 * @returns A Hono app with the six forwarded routes and the shop routes.
 */
export function lnurlServerRoutes(deps: LnurlServerRouteDeps): Hono {
  const registerLimiter = new IpRateLimiter(30);
  const transferLimiter = new IpRateLimiter(30);
  const recoverLimiter = new IpRateLimiter(30);
  const metadataLimiter = new IpRateLimiter(120);
  const invoiceLimiter = new IpRateLimiter(20);
  const verifyLimiter = new IpRateLimiter(120);
  const callbackLimiter = new IpRateLimiter(120);
  const proofLimiter = new IpRateLimiter(120);
  const waitLimiter = new IpRateLimiter(120);
  const eventsLimiter = new IpRateLimiter(120);
  let openEvents = 0;
  /** The open event connections of each client that has one. */
  const eventClients = new Map<string | null, { open: number }>();

  const app = new Hono()
    .post('/lnurlpay/:pubkey', async (c) => {
      const route: LnurlServerRouteName = 'register';
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!registerLimiter.allow(clientKey, deps.now())) {
          return c.json(TOO_MANY, 429);
        }
        const pubkey = normalizeSparkPubkey(c.req.param('pubkey'));
        if (pubkey === null) {
          return c.json(NOT_FOUND, 404);
        }
        const text = await readCappedText(c.req.raw, LNURL_BODY_LIMIT_BYTES);
        if (text === null) {
          return c.json(TOO_LARGE, 413);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return c.json(NOT_FOUND, 404);
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json(NOT_FOUND, 404);
        }
        const parsedObject = parsed as Record<string, unknown>;
        for (const key of Object.keys(parsedObject)) {
          if (key !== 'username' && key.normalize('NFKC').toLowerCase() === 'username') {
            return c.json(NOT_FOUND, 404);
          }
        }
        const usernameRaw = parsedObject['username'];
        if (typeof usernameRaw !== 'string') {
          return c.json(NOT_FOUND, 404);
        }
        if (!/^[\x20-\x7e]*$/.test(usernameRaw)) {
          return c.json(NOT_FOUND, 404);
        }
        const name = normalizeUsername(usernameRaw);
        if (name === null) {
          return c.json(NOT_FOUND, 404);
        }
        const account = await deps.auth.getAccountByUsername(name);
        if (account === undefined || account.sparkPubkey !== pubkey) {
          return c.json(NOT_FOUND, 404);
        }
        const verifiedOwner = await deps.auth.getAccountByVerifiedSparkPubkey(pubkey);
        if (verifiedOwner !== undefined && verifiedOwner.id !== account.id) {
          return c.json(NOT_FOUND, 404);
        }
        const result = await callLnurlServer(deps.config, deps.fetchImpl, {
          method: 'POST',
          segments: ['lnurlpay', pubkey],
          headers: c.req.raw.headers,
          body: JSON.stringify(parsedObject),
          timeoutMs: LNURL_SERVER_TIMEOUT_MS,
        });
        if (result.ok && result.status >= 200 && result.status < 300) {
          const marked = await deps.auth.markSparkPubkeyVerified(
            account.id,
            pubkey,
            name,
            deps.now(),
          );
          if (marked) {
            logEvent('account.wallet.verified', { accountId: account.id });
          } else {
            const current = await deps.auth.getAccount(account.id);
            if (
              current === undefined ||
              current.sparkPubkey !== pubkey ||
              typeof current.sparkPubkeyVerifiedAt !== 'number'
            ) {
              logEvent('account.wallet.unconfirmed', { accountId: account.id });
              return c.json(UNCONFIRMED, 409);
            }
          }
        }
        return mapUpstream(result, route, { registration: true });
      } catch {
        logEvent('lnurl_server.failed', { route });
        return c.json(UNAVAILABLE, 503);
      }
    })
    .post('/lnurlpay/:pubkey/transfer', async (c) => {
      const route: LnurlServerRouteName = 'transfer';
      try {
        const now = deps.now();
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!transferLimiter.allow(clientKey, now)) {
          return c.json(TOO_MANY, 429);
        }
        const toPubkey = normalizeSparkPubkey(c.req.param('pubkey'));
        if (toPubkey === null) {
          return c.json(NOT_FOUND, 404);
        }
        const text = await readCappedText(c.req.raw, LNURL_BODY_LIMIT_BYTES);
        if (text === null) {
          return c.json(TOO_LARGE, 413);
        }
        const read = readTransferClaim(text, now);
        if (
          read === null ||
          !transferSigned(deps.config.host.toLowerCase(), toPubkey, read.claim)
        ) {
          return c.json(NOT_FOUND, 404);
        }
        // Read after the body and the checks, right before admission: the
        // settle window counts from `forwardedAt`, which may precede the
        // upstream send only by the admission step.
        const pending = await deps.auth.markRecoveryForwarded({
          newSparkPubkey: toPubkey,
          oldSparkPubkey: read.claim.fromPubkey,
          username: read.claim.username,
          now: deps.now(),
        });
        if (pending === undefined) {
          return c.json(NOT_FOUND, 404);
        }
        logEvent('account.recovery.forwarded', { accountId: pending.accountId });
        const result = await callLnurlServer(deps.config, deps.fetchImpl, {
          method: 'POST',
          segments: ['lnurlpay', toPubkey, 'transfer'],
          headers: c.req.raw.headers,
          body: JSON.stringify(read.parsed),
          timeoutMs: LNURL_SERVER_TIMEOUT_MS,
        });
        if (result.ok && result.status >= 200 && result.status < 300) {
          const committed = await deps.auth.commitRecovery({
            accountId: pending.accountId,
            newSparkPubkey: toPubkey,
            now: deps.now(),
          });
          if (committed !== 'committed') {
            logEvent('account.recovery.unconfirmed', { accountId: pending.accountId });
            return c.json(UNCONFIRMED, 409);
          }
          logEvent('account.recovery.committed', { accountId: pending.accountId, via: 'claim' });
        }
        return mapUpstream(result, route, { registration: true });
      } catch {
        logEvent('lnurl_server.failed', { route });
        return c.json(UNAVAILABLE, 503);
      }
    })
    .post('/lnurlpay/:pubkey/recover', async (c) => {
      const route: LnurlServerRouteName = 'recover';
      try {
        const now = deps.now();
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!recoverLimiter.allow(clientKey, now)) {
          return c.json(TOO_MANY, 429);
        }
        const pubkey = normalizeSparkPubkey(c.req.param('pubkey'));
        if (pubkey === null) {
          return c.json(NOT_FOUND, 404);
        }
        const claimed = await deps.auth.isSparkPubkeyClaimed(pubkey);
        const pendingNew = claimed
          ? undefined
          : await deps.auth.getPendingRecoveryByNewSparkPubkey(pubkey, now);
        if (!claimed && pendingNew === undefined) {
          return c.json(NOT_FOUND, 404);
        }
        const text = await readCappedText(c.req.raw, LNURL_BODY_LIMIT_BYTES);
        if (text === null) {
          return c.json(TOO_LARGE, 413);
        }
        const sentAt = deps.now();
        const result = await callLnurlServer(deps.config, deps.fetchImpl, {
          method: 'POST',
          segments: ['lnurlpay', pubkey, 'recover'],
          headers: c.req.raw.headers,
          body: text,
          timeoutMs: LNURL_SERVER_TIMEOUT_MS,
        });
        await settleAfterLookup(
          { auth: deps.auth, now: deps.now },
          { pubkey, pendingNew, sentAt, result },
        );
        return mapUpstream(result, route);
      } catch {
        logEvent('lnurl_server.failed', { route });
        return c.json(UNAVAILABLE, 503);
      }
    })
    .get('/lnurlpay/:pubkey/metadata', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      const route: LnurlServerRouteName = 'metadata';
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!metadataLimiter.allow(clientKey, deps.now())) {
          return c.json(TOO_MANY, 429);
        }
        const pubkey = normalizeSparkPubkey(c.req.param('pubkey'));
        if (pubkey === null) {
          return c.json(NOT_FOUND, 404);
        }
        const account = await deps.auth.getAccountByVerifiedSparkPubkey(pubkey);
        if (account === undefined) {
          return c.json(NOT_FOUND, 404);
        }
        const result = await callLnurlServer(deps.config, deps.fetchImpl, {
          method: 'GET',
          segments: ['lnurlpay', pubkey, 'metadata'],
          search: rawSearch(c.req.url),
          headers: c.req.raw.headers,
          timeoutMs: LNURL_SERVER_TIMEOUT_MS,
        });
        return mapUpstream(result, route);
      } catch {
        logEvent('lnurl_server.failed', { route });
        return c.json(UNAVAILABLE, 503);
      }
    })
    .get('/lnurlp/:username/invoice', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      const route: LnurlServerRouteName = 'invoice';
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!invoiceLimiter.allow(clientKey, deps.now())) {
          return c.json(TOO_MANY, 429);
        }
        const username = normalizeUsername(c.req.param('username'));
        if (username === null) {
          return c.json(NOT_FOUND, 404);
        }
        const account = await deps.auth.getAccountByUsername(username);
        if (account === undefined || typeof account.sparkPubkeyVerifiedAt !== 'number') {
          return c.json(NOT_FOUND, 404);
        }
        const issuedAtMs = deps.now();
        const pending = await pendingCharge(deps, account.id, issuedAtMs);
        const result = await callLnurlServer(deps.config, deps.fetchImpl, {
          method: 'GET',
          segments: ['lnurlp', username, 'invoice'],
          search: rawSearch(c.req.url),
          headers: c.req.raw.headers,
          timeoutMs: LNURL_SERVER_TIMEOUT_MS,
        });
        if (
          pending !== null &&
          result.ok &&
          result.status >= 200 &&
          result.status < 300 &&
          (await recordPosInvoice(deps, pending, issuedAtMs, result.body)) === 'blocked'
        ) {
          // Another payment holds the hash: answer as when the upstream fails.
          return c.json(UNAVAILABLE, 503);
        }
        return mapUpstream(result, route);
      } catch {
        logEvent('lnurl_server.failed', { route });
        return c.json(UNAVAILABLE, 503);
      }
    })
    .get('/verify/:paymentHash', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      const route: LnurlServerRouteName = 'verify';
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!verifyLimiter.allow(clientKey, deps.now())) {
          return c.json(TOO_MANY, 429);
        }
        const paymentHash = c.req.param('paymentHash');
        const result = await callLnurlServer(deps.config, deps.fetchImpl, {
          method: 'GET',
          segments: ['verify', paymentHash],
          headers: c.req.raw.headers,
          timeoutMs: LNURL_SERVER_TIMEOUT_MS,
        });
        return mapUpstream(result, route);
      } catch {
        logEvent('lnurl_server.failed', { route });
        return c.json(UNAVAILABLE, 503);
      }
    });
  const shop = deps.shopPayments;
  if (shop === undefined) {
    return app;
  }
  const v2 = deps.shopPaymentsV2 ?? new ShopPaymentsV2(shop, NO_SHOP_SPARK, claimedSparkDebts);
  // Registered after `/lnurlp/:username/invoice`, which keeps the literal
  // segment `invoice` (`/lnurlp/cb/invoice` stays the forward of user `cb`).
  return app
    .get('/lnurlp/cb/:username', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      const isV2 = isShopV2(c.req.queries());
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!callbackLimiter.allow(clientKey, deps.now())) {
          return isV2
            ? shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS })
            : shopError(503, 'Too many requests');
        }
        const found = await shopAccount(deps, c.req.param('username'));
        if (found === null) {
          return isV2 ? shopV2Error('UNKNOWN_LINK') : shopError(404, 'Not found');
        }
        if (isV2) {
          return await v2.callback(found.account, found.username, c.req.queries(), clientKey);
        }
        return await shop.callback(found.account, found.username, {
          amount: c.req.query('amount') ?? null,
          quote: c.req.query('quote') ?? null,
          method: c.req.query('method') ?? null,
          asset: c.req.query('asset') ?? null,
          repeated: repeatedKey(c.req.queries(), ['quote', 'method', 'asset', 'amount']),
        });
      } catch (error) {
        const failed = shopRouteFailed('callback', error, UNAVAILABLE.error);
        return isV2 ? shopV2Error('INTERNAL_ERROR') : failed;
      }
    })
    .get('/lnurlp/tx/:username', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        const overLimit = !proofLimiter.allow(clientKey, deps.now());
        const found = await shopAccount(deps, c.req.param('username'));
        if (found === null) {
          return overLimit
            ? shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS })
            : shopV2Error('UNKNOWN_LINK');
        }
        // The version is the quote's: null leaves a v1 quote to v1.
        const answer = await handleShopProofV2(
          v2,
          found.account,
          c.req.queries(),
          overLimit,
          clientKey,
        );
        if (answer !== null) {
          return answer;
        }
        return await handleShopProof(
          shop,
          found.account,
          found.username,
          {
            // The v1 quote that made the answer null.
            quote: c.req.query('quote')!,
            method: c.req.query('method') ?? null,
            asset: c.req.query('asset') ?? null,
            tx: c.req.query('tx') ?? null,
            hex: c.req.query('hex') ?? null,
            repeated: repeatedKey(c.req.queries(), ['quote', 'method', 'asset', 'tx', 'hex']),
          },
          overLimit,
        );
      } catch (error) {
        // A 5xx, so the wallet repeats the proof, as it does after any 5xx. The
        // v2 body holds every v1 field: the failed store cannot tell the version.
        shopRouteFailed('proof', error, 'Payment is being confirmed');
        return shopV2Error('PROOF_PENDING', { retryAfter: SHOP_V2_PROOF_RETRY_SECONDS });
      }
    })
    .get('/lnurlp/status/:payment', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!waitLimiter.allow(clientKey, deps.now())) {
          return shopV2Error('RATE_LIMITED', { retryAfter: SHOP_V2_RETRY_SECONDS });
        }
        return await v2.status(c.req.param('payment'), c.req.queries());
      } catch (error) {
        shopRouteFailed('status', error, UNAVAILABLE.error);
        return shopV2Error('INTERNAL_ERROR');
      }
    })
    .get('/lnurlp/wait/:payment', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!waitLimiter.allow(clientKey, deps.now())) {
          return shopError(429, 'Too many requests');
        }
        const paymentId = normalizeUuid(c.req.param('payment'));
        const body =
          paymentId === null
            ? null
            : await shop.wait(
                paymentId,
                c.req.query('since') ?? null,
                deps.waitTimeoutMs ?? WAIT_SATS_TIMEOUT_MS,
              );
        return body === null ? shopError(404, 'Not found') : shopResponse(body, 200);
      } catch (error) {
        return shopRouteFailed('wait', error, UNAVAILABLE.error);
      }
    })
    .get('/lnurlp/events/:username', async (c) => {
      if (c.req.method !== 'GET') {
        return c.notFound();
      }
      try {
        const clientKey = clientRateLimitKey(c, deps.trustedProxies);
        if (!eventsLimiter.allow(clientKey, deps.now())) {
          return shopError(429, 'Too many requests');
        }
        const found = await shopAccount(deps, c.req.param('username'));
        if (found === null) {
          return shopError(404, 'Not found');
        }
        const subject = eventSubject(c.req.queries());
        if (subject === null) {
          return shopError(400, 'Name one charge or one payment');
        }
        const client = eventClients.get(clientKey) ?? { open: 0 };
        if (client.open >= SHOP_EVENTS_MAX_CONNECTIONS_PER_CLIENT) {
          return shopError(429, 'Too many requests');
        }
        if (openEvents >= SHOP_EVENTS_MAX_CONNECTIONS) {
          logEvent('shop.events.unavailable');
          return shopError(503, UNAVAILABLE.error);
        }
        openEvents += 1;
        client.open += 1;
        eventClients.set(clientKey, client);
        const stream = shopPaymentEventStream(
          {
            store: shop.store,
            compare: (paymentId, left) => v2.confirmSources(paymentId, left),
            now: deps.now,
          },
          found.account.id,
          subject,
          () => {
            openEvents -= 1;
            client.open -= 1;
            if (client.open === 0) {
              eventClients.delete(clientKey);
            }
          },
        );
        return c.body(stream, 200, EVENT_STREAM_HEADERS);
      } catch (error) {
        return shopRouteFailed('events', error, UNAVAILABLE.error);
      }
    });
}
