/**
 * Routes for the Fond payout queue. Mounted always; they answer 404 unless
 * `PAYOUT_SIGNER=fond`.
 *
 * `GET /health` is public and unauthenticated. It reports whether queued
 * payouts are being paid. `GET /summary` is public and reads the Fond
 * account's completed wallet totals, latest balance snapshot, and paid
 * payouts. `GET /payments` is public and lists the account's completed
 * payments. `GET /payments/events` is public and tells an open connection when
 * that list or the price of 1 BTC changes. The other routes are the member session of the single `fond`
 * account that pays the queued instructions from its own in-app wallet. The
 * API decides every payout in the ping path. Those routes only request the
 * recipient invoice and convert the stored USD amount at the current spot.
 * The API's paid worker detects settlement itself. Never log addresses,
 * payment hashes, BOLT11, or Spark invoices.
 *
 * `GET /summary` also reads the Fond's on-chain deposit address and returns
 * it as `onchainAddress` (`null` when none is registered).
 * `PUT /deposit-address` is the session route that stores it for the gated
 * Fond account.
 */

import { Hono } from 'hono';
import type { Account, AuthStore } from '@/lib/auth/store';
import { canSignFondPayouts } from '@/lib/auth/roles';
import { resolveSession } from '@/lib/auth/service';
import { fetchBtcUsdSpot } from '@/lib/btc-usd-spot';
import type { LnurlServerConfig, PayoutSigner } from '@/lib/config';
import { createHash, createHmac } from 'node:crypto';
import { base58, bech32, bech32m } from '@scure/base';
import { z } from 'zod';
import {
  FOND_CLAIM_LEASE_MS,
  FOND_OVERDUE_MS,
  type FondPayoutRow,
  type FondPayoutStore,
} from '@/lib/fond-payout-store';
import {
  FOND_EVENTS_MAX_CONNECTIONS,
  comparableWallet,
  fondPaymentEventStream,
  type FondPaymentFeed,
} from '@/lib/fond-payment-feed';
import type { FxSpotStore } from '@/lib/fx-spot-store';
import type { FetchFn } from '@/lib/lnurlp';
import { logEvent } from '@/lib/log';
import { addUtcDays } from '@/lib/member-habit';
import { usdToMsat } from '@/lib/money';
import { accountByReceivingAddress } from '@/lib/receiving-address';
import { encodeSparkInvoice, uuidV7 } from '@/lib/spark-invoice';
import { normalizeUuid } from '@/lib/uuid';
import type { WalletPaymentRecord, WalletStore } from '@/lib/wallet-store';
import { newestFirst, type ObservedPaymentStore } from '@/lib/wallet-transfer-store';
import { bearerToken } from '@/routes/me';
import {
  issueGiftInvoice,
  type GiftActionDeps,
  type IssueGiftInvoiceResult,
} from '@/routes/invoices';

/** Collaborators the `/fond` routes need. */
export interface FondRouteDeps {
  /** Shared auth persistence port for session resolution. */
  authStore: AuthStore;
  /** Durable payout queue. */
  fondPayoutStore: FondPayoutStore;
  /** Wallet snapshots and payments of the Fond account. */
  walletStore: WalletStore;
  /** Completed payments the server saw at the source and the wallet has not reported yet. */
  observedPayments: ObservedPaymentStore;
  /** Tells open connections that the payment list or the price changed. */
  paymentFeed: FondPaymentFeed;
  /** Stored price of 1 BTC a new connection starts with. */
  fxSpotStore: Pick<FxSpotStore, 'latest'>;
  /** Compares one wallet with the source now; omitted when the server cannot read wallets. */
  compareWallet?: (walletPubkey: string) => Promise<boolean>;
  /** `PAYOUT_SIGNER`; only `fond` mounts the surface. */
  payoutSigner: PayoutSigner;
  /** `FOND_USERNAME`; the one account allowed on the surface. */
  fondUsername: string;
  /** Secret key for public payment ids; the payment list is unavailable without it. */
  spendApiToken: string | undefined;
  /** Clock, epoch milliseconds. */
  now: () => number;
  /** Injected fetch for the BTC/USD spot and LNURL-pay. */
  fetchImpl: FetchFn;
  /** LNURL server config; omitted when off. */
  lnurlServer?: LnurlServerConfig;
  /** `true` when free in-app payments are on (Spark invoices on the invoice route). */
  freePayments?: boolean;
  /** Random bytes for the Spark invoice id; default `crypto.getRandomValues`. */
  randomBytes?: (length: number) => Uint8Array;
  /** Extracted issue collaborators (stores, recorder, funding, gifts). */
  actions: GiftActionDeps;
}

/** Today's open payout row in the `GET /fond/payouts` body. */
interface FondPayoutListRow {
  id: string;
  kind: string;
  status: string;
  utcDay: string;
  paymentHash: string | null;
}

/** `503` body when the spot is missing or unusable. */
export const FOND_PRICE_UNAVAILABLE = 'Price unavailable';

/** `409` body when the priced amount rounds below one sat. */
export const FOND_AMOUNT_BELOW_ONE_SAT = 'Amount below one sat';

/** `409` body while another request owns the `issuing` claim. */
export const FOND_INVOICE_IN_PROGRESS = 'Invoice in progress';

/** `403` body for a session that is not the Fond account. */
export const FOND_ONLY = 'Fond only';

/** `503` body when a payout store read or transition throws. */
const PAYOUTS_UNAVAILABLE = 'Payouts are unavailable';

/** `Cache-Control` for the public Fond probe, summary, and payment list. */
const FOND_NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** `503` body when the Fond summary reads throw or a sat sum is not safely representable. */
const SUMMARY_UNAVAILABLE = 'Fond summary is unavailable';

/** `503` body when the Fond payment list or its counterparty lookup throws. */
const PAYMENTS_UNAVAILABLE = 'Fond payments are unavailable';

/** Headers of the `GET /fond/payments/events` stream; the last one keeps a proxy from holding it back. */
const EVENT_STREAM_HEADERS = {
  ...FOND_NO_STORE,
  'Content-Type': 'text/event-stream; charset=utf-8',
  'X-Accel-Buffering': 'no',
} as const;

/** Completed payments in one `GET /fond/payments` page. */
const PAYMENTS_PAGE_SIZE = 50;

/** Canonical unpadded base64url text. */
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** Public payment id: first 16 lowercase hex characters of its HMAC-SHA-256 digest. */
const PUBLIC_PAYMENT_ID_RE = /^[0-9a-f]{16}$/;

/** What the list needs of a payment, reported by the wallet or only observed at the source. */
type ListedPayment = Pick<
  WalletPaymentRecord,
  | 'paymentId'
  | 'direction'
  | 'amountSats'
  | 'paidAt'
  | 'category'
  | 'counterpartyAccountId'
  | 'paymentHash'
  | 'invoice'
>;

/** Exclusive `(paidAt, public id)` position of a `GET /fond/payments` page. */
interface FondPaymentsCursor {
  paidAt: Date;
  id: string;
}

/** Known account on the other side of a Fond payment. */
interface FondPaymentCounterparty {
  accountId: string;
  username: string | null;
  name: string | null;
}

/** Fiat amount fixed when a matching paid Fond payout was created. */
interface FondPaymentStoredFiat {
  currency: 'USD';
  amount: string;
}

/** One public `GET /fond/payments` row. */
interface FondPaymentListRow {
  id: string;
  direction: 'in' | 'out';
  amountSats: number;
  paidAt: string;
  counterparty: FondPaymentCounterparty | null;
  storedFiat: FondPaymentStoredFiat | null;
}

/**
 * Encode the last row of a page as an opaque cursor.
 * Unlike `encodeWalletPaymentCursor` / `decodeWalletPaymentCursor` in `src/routes/debug-wallet.ts`, this carries the keyed public id, never the stored payment id.
 *
 * @param row - Last returned payment.
 * @param key - Server secret used to derive the public id.
 * @returns Canonical unpadded base64url JSON `{ paidAt, id }` with only the public id.
 */
function encodeFondPaymentsCursor(row: ListedPayment, key: string): string {
  return Buffer.from(
    JSON.stringify({
      paidAt: row.paidAt.toISOString(),
      id: publicPaymentId(row.paymentId, key),
    }),
    'utf8',
  ).toString('base64url');
}

/**
 * Decode a `before` cursor, rejecting malformed text and non-canonical payloads.
 *
 * @param raw - `before` query value, or `undefined` when omitted.
 * @returns The exclusive cursor, `null` for the first page, or `false` when invalid.
 */
function decodeFondPaymentsCursor(raw: string | undefined): FondPaymentsCursor | null | false {
  if (raw === undefined) {
    return null;
  }
  if (!BASE64URL_RE.test(raw)) {
    return false;
  }
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.toString('utf8'));
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  if (
    Object.keys(parsed).length !== 2 ||
    !Object.hasOwn(parsed, 'paidAt') ||
    !Object.hasOwn(parsed, 'id')
  ) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  const paidAtText = record['paidAt'];
  const id = record['id'];
  if (
    typeof paidAtText !== 'string' ||
    paidAtText.length !== 24 ||
    typeof id !== 'string' ||
    !PUBLIC_PAYMENT_ID_RE.test(id)
  ) {
    return false;
  }
  const paidAt = new Date(paidAtText);
  if (Number.isNaN(paidAt.getTime()) || paidAt.toISOString() !== paidAtText) {
    return false;
  }
  return { paidAt, id };
}

/**
 * Stable public React key for a wallet payment without exposing its stored id.
 *
 * @param paymentId - Stored wallet payment id.
 * @param key - Server secret used as the HMAC key.
 * @returns First 16 lowercase hex characters of its HMAC-SHA-256 digest.
 */
function publicPaymentId(paymentId: string, key: string): string {
  return createHmac('sha256', key)
    .update(`fond-payment-id:${paymentId}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/** The completed payment whose public id a cursor names, if any. */
function cursorPayment(
  rows: readonly ListedPayment[],
  id: string,
  key: string,
): ListedPayment | null {
  return rows.find((row) => publicPaymentId(row.paymentId, key) === id) ?? null;
}

/**
 * Completed payments of the Fond, newest first: what its wallet reported, and
 * what the server saw at the source before the report arrived. An observed row
 * names nobody, because only a report tells a direct transfer from a payment
 * out of a conversation.
 *
 * @param deps - Route collaborators.
 * @param account - Fond account.
 * @param limit - Maximum rows.
 * @param window - Exclusive keyset position, or the exact time to look at.
 * @returns At most `limit` rows, each payment once.
 */
async function completedPayments(
  deps: FondRouteDeps,
  account: Account,
  limit: number,
  window: { after?: { paidAt: Date; paymentId: string } | undefined; paidAt?: Date },
): Promise<ListedPayment[]> {
  const readReported = (): Promise<ListedPayment[]> =>
    deps.walletStore.listPayments(account.id, limit, window.after, {
      status: 'completed',
      ...(window.paidAt === undefined ? {} : { paidAt: window.paidAt }),
    });
  const before = await readReported();
  const wallet = comparableWallet(account);
  if (wallet === null) {
    return before;
  }
  const observed = await deps.observedPayments.listObservedPayments(account.id, wallet, limit, {
    ...window,
    // A full page needs no row older than its last one.
    since: before.length < limit ? undefined : before[before.length - 1]?.paidAt,
  });
  // A report stored after the first read is in neither list above: it was not there
  // yet, and its transfer is no longer observed. Reading the reports last finds it.
  const reported = await readReported();
  const reportedIds = new Set(reported.map((row) => row.paymentId));
  const rows: ListedPayment[] = [
    ...reported,
    ...observed
      .filter((payment) => !reportedIds.has(payment.id))
      .map((payment) => ({
        paymentId: payment.id,
        direction: payment.direction,
        amountSats: payment.amountSats,
        paidAt: payment.paidAt,
        category: 'unknown' as const,
        counterpartyAccountId: null,
        paymentHash: null,
        invoice: payment.sparkInvoice,
      })),
  ];
  return rows
    .sort((left, right) =>
      newestFirst(
        { paidAt: left.paidAt, id: left.paymentId },
        { paidAt: right.paidAt, id: right.paymentId },
      ),
    )
    .slice(0, limit);
}

/**
 * Project a payment to the public Fond list row.
 *
 * @param row - Completed payment.
 * @param counterparties - Known non-platform accounts by id.
 * @param paidUsd - Stored USD amount of each outgoing row's paid payout, by hash or invoice.
 * @param publicIdKey - Server secret used to derive the public id.
 * @returns Only the public id, direction, amount, time, counterparty, and stored fiat.
 */
function publicPaymentRow(
  row: ListedPayment,
  counterparties: ReadonlyMap<string, FondPaymentCounterparty>,
  paidUsd: ReadonlyMap<string, string>,
  publicIdKey: string,
): FondPaymentListRow {
  // Only a member-to-member transfer or a direct member payout names the other account.
  // A gift category can come from a conversation invoice, whose payer stays private.
  const counterpartyAccountId = row.category === 'member' ? row.counterpartyAccountId : null;
  const counterparty =
    counterpartyAccountId === null ? null : (counterparties.get(counterpartyAccountId) ?? null);
  const amountUsd =
    row.direction === 'out'
      ? ((row.paymentHash === null ? undefined : paidUsd.get(row.paymentHash)) ??
        (row.invoice === null ? undefined : paidUsd.get(row.invoice)))
      : undefined;
  return {
    id: publicPaymentId(row.paymentId, publicIdKey),
    direction: row.direction,
    amountSats: row.amountSats,
    paidAt: row.paidAt.toISOString(),
    counterparty,
    storedFiat: amountUsd === undefined ? null : { currency: 'USD', amount: amountUsd },
  };
}

/** Convert a non-negative bigint sat total to a JSON-safe number. */
function safeSats(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('sat total is not a safe JSON number');
  }
  return Number(value);
}

/**
 * Resolve the session account for a `/fond` request.
 *
 * @param deps - Route collaborators.
 * @param header - `Authorization` header.
 * @returns The account, or `undefined` when unauthenticated.
 */
async function sessionAccount(
  deps: FondRouteDeps,
  header: string | undefined,
): Promise<Account | undefined> {
  const token = bearerToken(header);
  if (token === null) {
    return undefined;
  }
  return (await resolveSession(deps.authStore, deps.now(), token)) ?? undefined;
}

/**
 * The Fond session rule: a session whose account `canSignFondPayouts` accepts
 * for `FOND_USERNAME`.
 *
 * @param deps - Route collaborators.
 * @param header - `Authorization` header.
 * @returns The session account, or the 401/403 refusal.
 */
async function fondSessionAccount(
  deps: FondRouteDeps,
  header: string | undefined,
): Promise<{ account: Account } | { status: 401 | 403; error: string }> {
  const account = await sessionAccount(deps, header);
  if (account === undefined) {
    return { status: 401, error: 'Unauthorized' };
  }
  if (!canSignFondPayouts(account, deps.fondUsername)) {
    return { status: 403, error: FOND_ONLY };
  }
  return { account };
}

/** Open row projection for `GET /fond/payouts`. */
function listRow(row: FondPayoutRow): FondPayoutListRow {
  const paymentHash =
    row.status === 'invoiced' || row.status === 'settling' ? row.paymentHash : null;
  return { id: row.id, kind: row.kind, status: row.status, utcDay: row.utcDay, paymentHash };
}

/** UTC day key `YYYY-MM-DD`. */
function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** `PUT /fond/deposit-address` body. */
const depositAddressBody = z.object({ address: z.string() });

/** `400` body when the deposit address is missing or not a Bitcoin mainnet address. */
const DEPOSIT_ADDRESS_INVALID =
  'Expected a JSON body with an "address" that is a Bitcoin mainnet address';

/** True for a Base58Check P2PKH (version `0x00`) or P2SH (`0x05`) mainnet address. */
function isBase58MainnetAddress(address: string): boolean {
  let bytes: Uint8Array;
  try {
    bytes = base58.decode(address);
  } catch {
    return false;
  }
  if (bytes.length !== 25 || (bytes[0] !== 0x00 && bytes[0] !== 0x05)) {
    return false;
  }
  const payload = bytes.subarray(0, 21);
  const check = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest();
  return check.subarray(0, 4).equals(bytes.subarray(21));
}

/**
 * True for a segwit mainnet address: `bc1q` v0 in bech32 with a 20- or
 * 32-byte program, or `bc1p` v1 (taproot) in bech32m with a 32-byte program.
 */
function isSegwitMainnetAddress(address: string): boolean {
  const lower = address.toLowerCase();
  const version = lower.startsWith('bc1q') ? 0 : lower.startsWith('bc1p') ? 1 : null;
  if (version === null) {
    return false;
  }
  const decoded = (version === 0 ? bech32 : bech32m).decodeUnsafe(address);
  if (decoded === undefined || decoded.prefix !== 'bc') {
    return false;
  }
  const program = bech32.fromWordsUnsafe(decoded.words.slice(1));
  if (program === undefined) {
    return false;
  }
  return version === 0 ? program.length === 20 || program.length === 32 : program.length === 32;
}

/**
 * Canonical form of a Bitcoin mainnet address with a verified checksum.
 *
 * @param address - Address as sent by the client.
 * @returns The address (a segwit address lower-cased), or `null` when it is
 *   not a valid mainnet P2PKH, P2SH, P2WPKH, P2WSH, or P2TR address.
 */
function mainnetAddress(address: string): string | null {
  if (isSegwitMainnetAddress(address)) {
    return address.toLowerCase();
  }
  return isBase58MainnetAddress(address) ? address : null;
}

/**
 * Release an `issuing` claim, reporting a store failure to the caller.
 *
 * @param deps - Route collaborators.
 * @param id - Payout row id.
 * @returns `true` when the guarded transition moved the row, `false` when it
 *   threw or the row was no longer `issuing`.
 */
async function releaseClaim(deps: FondRouteDeps, id: string): Promise<boolean> {
  try {
    return (await deps.fondPayoutStore.releaseClaim(id)) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Map an issue result refusal to the queue: an issue-side 4xx text is stored
 * as `failed` and returned as 409; transport/configuration failures release
 * the claim back to `owed` and keep their status.
 *
 * @param deps - Route collaborators.
 * @param id - Payout row id.
 * @param result - Issue action result.
 * @returns Status and error text for the route response.
 */
async function refusedInvoice(
  deps: FondRouteDeps,
  id: string,
  result: Extract<IssueGiftInvoiceResult, { ok: false }>,
): Promise<{
  status: 400 | 403 | 409 | 502 | 503;
  error: string;
  code?: 'credit_closed';
}> {
  if (result.status < 500) {
    try {
      const failed = await deps.fondPayoutStore.markFailed(id, result.error);
      if (failed === undefined) {
        logEvent('fond.invoice.failed');
        return { status: 503, error: PAYOUTS_UNAVAILABLE };
      }
    } catch {
      logEvent('fond.invoice.failed');
      return { status: 503, error: PAYOUTS_UNAVAILABLE };
    }
    return {
      status: 409,
      error: result.error,
      ...(result.code === undefined ? {} : { code: result.code }),
    };
  }
  if (!(await releaseClaim(deps, id))) {
    logEvent('fond.invoice.failed');
    return { status: 503, error: PAYOUTS_UNAVAILABLE };
  }
  return { status: result.status, error: result.error };
}

/**
 * Build the recipient's fee-free Spark invoice for one payout invoice.
 *
 * Only when free in-app payments are on and the stored address resolves to a
 * verified in-app wallet (`accountByReceivingAddress`). The memo names the
 * BOLT11 payment hash, like `zap:<paymentHash>` for zaps. An encoding or
 * account-lookup failure logs `fond.spark_invoice.issue_failed` and resolves
 * `null`, so the BOLT11 stays payable over Lightning.
 *
 * @param deps - Route collaborators.
 * @param address - Stored recipient Lightning Address.
 * @param paymentHash - BOLT11 payment hash.
 * @param amountMsat - Invoice amount in millisatoshis (whole sats).
 * @returns `spark1…`, or `null` when the feature is off, the recipient has no
 *   verified wallet, or issuing failed.
 */
async function payoutSparkInvoice(
  deps: FondRouteDeps,
  address: string,
  paymentHash: string,
  amountMsat: number,
): Promise<string | null> {
  if (deps.freePayments !== true) {
    return null;
  }
  try {
    const receiver = await accountByReceivingAddress(
      deps.actions.authStore,
      address,
      deps.lnurlServer,
    );
    if (receiver === undefined) {
      return null;
    }
    const randomBytes =
      deps.randomBytes ?? ((length: number) => crypto.getRandomValues(new Uint8Array(length)));
    return encodeSparkInvoice({
      identityPublicKey: receiver.receiving.sparkPubkey,
      id: uuidV7(deps.now(), randomBytes(10)),
      memo: `fond:${paymentHash}`,
      amountSats: Math.floor(amountMsat / 1000),
    });
  } catch {
    logEvent('fond.spark_invoice.issue_failed');
    return null;
  }
}

/**
 * Build the `/fond` route group.
 *
 * `GET /health`, `GET /summary`, `GET /payments`, and `GET /payments/events`
 * are public and do not read a session. The other routes are the fond payer's session routes.
 *
 * @param deps - Auth, queue, wallet, payment feed, switch, username, clock, fetch, LNURL
 *   config, free-payment switch, and the extracted issue collaborators.
 * @returns Hono app mounted at `/fond`.
 */
export function fondRoutes(deps: FondRouteDeps): Hono {
  const publicPaymentIdKey = deps.spendApiToken?.trim() ?? '';
  const authGate = async (
    header: string | undefined,
  ): Promise<{ status: 401 | 403; error: string } | null> => {
    const gate = await fondSessionAccount(deps, header);
    return 'account' in gate ? null : gate;
  };

  return new Hono()
    .get('/health', async (c) => {
      if (deps.payoutSigner !== 'fond') {
        return c.json({ error: 'Not found' }, 404, FOND_NO_STORE);
      }
      const nowMs = deps.now();
      const today = utcDay(nowMs);
      const yesterday = addUtcDays(today, -1);
      let todayRows: FondPayoutRow[];
      let yesterdayRows: FondPayoutRow[];
      try {
        todayRows = await deps.fondPayoutStore.listOpen(today);
        yesterdayRows = await deps.fondPayoutStore.listOpen(yesterday);
      } catch {
        logEvent('fond.payouts.failed');
        return c.json({ status: 'unavailable' }, 503, FOND_NO_STORE);
      }
      const open = todayRows.length;
      const overdue =
        todayRows.filter((row) => nowMs - row.createdAt.getTime() > FOND_OVERDUE_MS).length +
        yesterdayRows.length;
      if (overdue > 0) {
        return c.json({ status: 'overdue', open, overdue }, 503, FOND_NO_STORE);
      }
      return c.json({ status: 'ok', open }, 200, FOND_NO_STORE);
    })
    .get('/summary', async (c) => {
      if (deps.payoutSigner !== 'fond') {
        return c.json({ error: 'Not found' }, 404, FOND_NO_STORE);
      }
      try {
        const account = await deps.authStore.getAccountByUsername(deps.fondUsername);
        if (account === undefined || !canSignFondPayouts(account, deps.fondUsername)) {
          return c.json(
            {
              username: deps.fondUsername,
              receivedSats: 0,
              paidOutSats: 0,
              feesSats: 0,
              balanceSats: null,
              balanceSyncedAt: null,
              payoutsPaid: 0,
              payoutsPaidUsd: '0.00',
              onchainAddress: null,
            },
            200,
            FOND_NO_STORE,
          );
        }
        const [payments, balance, payouts, onchainAddress] = await Promise.all([
          deps.walletStore.paymentTotals(account.id),
          deps.walletStore.latestBalance(
            account.id,
            typeof account.sparkPubkeyVerifiedAt === 'number' ? account.sparkPubkey! : null,
          ),
          deps.fondPayoutStore.paidTotals(),
          deps.fondPayoutStore.depositAddress(account.id),
        ]);
        return c.json(
          {
            username: deps.fondUsername,
            receivedSats: safeSats(payments.receivedSats),
            paidOutSats: safeSats(payments.paidOutSats),
            feesSats: safeSats(payments.feesSats),
            balanceSats: balance === undefined ? null : balance.balanceSats,
            balanceSyncedAt: balance === undefined ? null : balance.syncedAt.toISOString(),
            payoutsPaid: payouts.payoutsPaid,
            payoutsPaidUsd: payouts.payoutsPaidUsd,
            onchainAddress,
          },
          200,
          FOND_NO_STORE,
        );
      } catch {
        logEvent('fond.summary.failed');
        return c.json({ error: SUMMARY_UNAVAILABLE }, 503, FOND_NO_STORE);
      }
    })
    .get('/payments', async (c) => {
      /**
       * Public by the Wallet data rule (CONTRIBUTING.md, Wallet data) and Core Principle 9
       * (CONCEPT.md): the Fond is a 21.gifts application, so its transactions are public, and a
       * member's direct transfer to or from the Fond belongs to the Fond. A payment that came through
       * a conversation stays private, so only a `member` row names the other side. No fee, invoice,
       * hash, destination, description, method, or category is returned.
       */
      if (deps.payoutSigner !== 'fond') {
        return c.json({ error: 'Not found' }, 404, FOND_NO_STORE);
      }
      if (publicPaymentIdKey === '') {
        logEvent('fond.payments.failed');
        return c.json({ error: PAYMENTS_UNAVAILABLE }, 503, FOND_NO_STORE);
      }
      const decodedBefore = decodeFondPaymentsCursor(c.req.query('before'));
      if (decodedBefore === false) {
        return c.json({ error: 'Invalid cursor' }, 400, FOND_NO_STORE);
      }
      const before: FondPaymentsCursor | null = decodedBefore;
      try {
        const account = await deps.authStore.getAccountByUsername(deps.fondUsername);
        if (account === undefined || !canSignFondPayouts(account, deps.fondUsername)) {
          return c.json({ payments: [], next: null }, 200, FOND_NO_STORE);
        }
        let keyset: { paidAt: Date; paymentId: string } | undefined;
        if (before !== null) {
          const matching = await completedPayments(deps, account, Number.MAX_SAFE_INTEGER, {
            paidAt: before.paidAt,
          });
          const cursorRow = cursorPayment(matching, before.id, publicPaymentIdKey);
          if (cursorRow === null) {
            return c.json({ error: 'Invalid cursor' }, 400, FOND_NO_STORE);
          }
          keyset = { paidAt: cursorRow.paidAt, paymentId: cursorRow.paymentId };
        }
        const rows = await completedPayments(deps, account, PAYMENTS_PAGE_SIZE + 1, {
          after: keyset,
        });
        const hasMore = rows.length > PAYMENTS_PAGE_SIZE;
        const page = rows.slice(0, PAYMENTS_PAGE_SIZE);
        const counterpartyIds = [
          ...new Set(
            page
              .filter((row) => row.category === 'member')
              .map((row) => row.counterpartyAccountId)
              .filter((id): id is string => id !== null),
          ),
        ];
        const counterparties = new Map<string, FondPaymentCounterparty>();
        if (counterpartyIds.length > 0) {
          for (const account of await deps.authStore.getAccounts(counterpartyIds)) {
            if (account.isPlatform !== true) {
              counterparties.set(account.id, {
                accountId: account.id,
                username: account.username ?? null,
                name: account.name,
              });
            }
          }
        }
        const outgoingHashes = [
          ...new Set(
            page
              .filter((row) => row.direction === 'out')
              .map((row) => row.paymentHash)
              .filter((hash): hash is string => hash !== null),
          ),
        ];
        const outgoingInvoices = [
          ...new Set(
            page
              .filter((row) => row.direction === 'out')
              .map((row) => row.invoice)
              .filter((invoice): invoice is string => invoice !== null),
          ),
        ];
        const paidUsd =
          outgoingHashes.length === 0 && outgoingInvoices.length === 0
            ? new Map<string, string>()
            : await deps.fondPayoutStore.paidUsdByPaymentHashOrInvoice(
                outgoingHashes,
                outgoingInvoices,
              );
        const next = hasMore
          ? encodeFondPaymentsCursor(page[page.length - 1] as ListedPayment, publicPaymentIdKey)
          : null;
        return c.json(
          {
            payments: page.map((row) =>
              publicPaymentRow(row, counterparties, paidUsd, publicPaymentIdKey),
            ),
            next,
          },
          200,
          FOND_NO_STORE,
        );
      } catch {
        logEvent('fond.payments.failed');
        return c.json({ error: PAYMENTS_UNAVAILABLE }, 503, FOND_NO_STORE);
      }
    })
    .get('/payments/events', (c) => {
      if (deps.payoutSigner !== 'fond') {
        return c.json({ error: 'Not found' }, 404, FOND_NO_STORE);
      }
      if (publicPaymentIdKey === '' || deps.paymentFeed.size >= FOND_EVENTS_MAX_CONNECTIONS) {
        logEvent('fond.payments.events_unavailable');
        return c.json({ error: PAYMENTS_UNAVAILABLE }, 503, FOND_NO_STORE);
      }
      // `HEAD` runs this handler too, and nobody would read or end its stream.
      if (c.req.method === 'HEAD') {
        return c.body(null, 200, EVENT_STREAM_HEADERS);
      }
      const compare = async (): Promise<boolean> => {
        const account = await deps.authStore.getAccountByUsername(deps.fondUsername);
        const wallet =
          account !== undefined && canSignFondPayouts(account, deps.fondUsername)
            ? comparableWallet(account)
            : null;
        return wallet !== null && (await deps.compareWallet?.(wallet)) === true;
      };
      return c.body(
        fondPaymentEventStream(deps.paymentFeed, compare, () => deps.fxSpotStore.latest()),
        200,
        EVENT_STREAM_HEADERS,
      );
    })
    .get('/payouts', async (c) => {
      if (deps.payoutSigner !== 'fond') {
        return c.json({ error: 'Not found' }, 404);
      }
      const denied = await authGate(c.req.header('authorization'));
      if (denied !== null) {
        return c.json({ error: denied.error }, denied.status);
      }
      const today = utcDay(deps.now());
      try {
        const rows = await deps.fondPayoutStore.listOpen(today);
        return c.json({ payouts: rows.map(listRow) }, 200);
      } catch {
        logEvent('fond.payouts.failed');
        return c.json({ error: 'Payouts are unavailable' }, 503);
      }
    })
    .post('/payouts/:id/invoice', async (c) => {
      if (deps.payoutSigner !== 'fond') {
        return c.json({ error: 'Not found' }, 404);
      }
      const denied = await authGate(c.req.header('authorization'));
      if (denied !== null) {
        return c.json({ error: denied.error }, denied.status);
      }
      const id = normalizeUuid(c.req.param('id'));
      if (id === null) {
        return c.json({ error: 'Not found' }, 404);
      }
      let row: Awaited<ReturnType<FondPayoutStore['get']>>;
      try {
        row = await deps.fondPayoutStore.get(id);
      } catch {
        logEvent('fond.invoice.failed');
        return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
      }
      if (row === undefined) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (row.status === 'invoiced') {
        if (row.bolt11 === null || row.paymentHash === null) {
          return c.json({ error: 'Not payable' }, 409);
        }
        return c.json(
          {
            id: row.id,
            bolt11: row.bolt11,
            paymentHash: row.paymentHash,
            sparkInvoice: row.sparkInvoice,
          },
          200,
        );
      }
      if (row.status === 'issuing') {
        const cutoff = new Date(deps.now() - FOND_CLAIM_LEASE_MS);
        if (row.claimedAt === null || row.claimedAt >= cutoff) {
          return c.json({ error: FOND_INVOICE_IN_PROGRESS }, 409);
        }
        let reclaimed: FondPayoutRow | undefined;
        try {
          reclaimed = await deps.fondPayoutStore.claimStaleIssuing(row.id, cutoff);
        } catch {
          logEvent('fond.invoice.failed');
          return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
        }
        if (reclaimed === undefined) {
          return c.json({ error: FOND_INVOICE_IN_PROGRESS }, 409);
        }
        row = reclaimed;
      } else {
        if (row.status !== 'owed') {
          return c.json({ error: 'Not payable' }, 409);
        }
        if (row.utcDay !== utcDay(deps.now())) {
          return c.json({ error: 'Not payable' }, 409);
        }
      }

      if (row.status === 'owed') {
        let claimed: FondPayoutRow | null;
        try {
          claimed = await deps.fondPayoutStore.claimForInvoice(row.id, utcDay(deps.now()));
        } catch {
          logEvent('fond.invoice.failed');
          return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
        }
        if (claimed === null) {
          let current: FondPayoutRow | undefined;
          try {
            current = await deps.fondPayoutStore.get(row.id);
          } catch {
            logEvent('fond.invoice.failed');
            return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
          }
          if (
            current?.status === 'invoiced' &&
            current.bolt11 !== null &&
            current.paymentHash !== null
          ) {
            return c.json(
              {
                id: current.id,
                bolt11: current.bolt11,
                paymentHash: current.paymentHash,
                sparkInvoice: current.sparkInvoice,
              },
              200,
            );
          }
          if (current?.status === 'issuing') {
            return c.json({ error: FOND_INVOICE_IN_PROGRESS }, 409);
          }
          return c.json({ error: 'Not payable' }, 409);
        }
        row = claimed;
      }

      let spot: string | null;
      try {
        spot = await fetchBtcUsdSpot(deps.fetchImpl);
      } catch {
        spot = null;
      }
      const amountMsat = spot === null ? null : usdToMsat(row.amountUsd, spot);
      if (amountMsat === null) {
        if (!(await releaseClaim(deps, row.id))) {
          logEvent('fond.invoice.failed');
          return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
        }
        return c.json({ error: FOND_PRICE_UNAVAILABLE }, 503);
      }
      if (amountMsat < 1000) {
        if (!(await releaseClaim(deps, row.id))) {
          logEvent('fond.invoice.failed');
          return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
        }
        return c.json({ error: FOND_AMOUNT_BELOW_ONE_SAT }, 409);
      }

      let result: IssueGiftInvoiceResult;
      try {
        result = await issueGiftInvoice(deps.actions, {
          address: row.address,
          amountMsat,
          comment: row.comment,
          ...(row.messageId === null || row.kind === 'welcome' ? {} : { messageId: row.messageId }),
          ...(row.groupMessageId === null ? {} : { groupMessageId: row.groupMessageId }),
          amountUsd: row.amountUsd,
          ...(row.kind === 'welcome' ? { serverPayoutKind: 'welcome' as const } : {}),
          shopPaymentUtcDay: row.utcDay,
        });
      } catch {
        await releaseClaim(deps, row.id);
        logEvent('fond.invoice.failed');
        return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
      }
      if (!result.ok) {
        const refusal = await refusedInvoice(deps, row.id, result);
        return c.json(
          refusal.code === undefined
            ? { error: refusal.error }
            : { error: refusal.error, code: refusal.code },
          refusal.status,
        );
      }
      const sparkInvoice = await payoutSparkInvoice(
        deps,
        row.address,
        result.invoice.paymentHash,
        amountMsat,
      );
      try {
        const stored = await deps.fondPayoutStore.setInvoiced(row.id, {
          invoiceId: result.invoice.id,
          paymentHash: result.invoice.paymentHash,
          bolt11: result.invoice.pr,
          sparkInvoice,
          amountMsat,
        });
        if (stored === undefined) {
          logEvent('fond.invoice.failed');
          return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
        }
      } catch {
        logEvent('fond.invoice.failed');
        return c.json({ error: PAYOUTS_UNAVAILABLE }, 503);
      }
      return c.json(
        {
          id: row.id,
          bolt11: result.invoice.pr,
          paymentHash: result.invoice.paymentHash,
          sparkInvoice,
        },
        200,
      );
    })
    .put('/deposit-address', async (c) => {
      if (deps.payoutSigner !== 'fond') {
        return c.json({ error: 'Not found' }, 404);
      }
      const gate = await fondSessionAccount(deps, c.req.header('authorization'));
      if (!('account' in gate)) {
        return c.json({ error: gate.error }, gate.status);
      }
      const parsed = depositAddressBody.safeParse(await c.req.json().catch(() => null));
      const address = parsed.success ? mainnetAddress(parsed.data.address) : null;
      if (address === null) {
        return c.json({ error: DEPOSIT_ADDRESS_INVALID }, 400);
      }
      try {
        if (await deps.fondPayoutStore.setDepositAddress(gate.account.id, address)) {
          logEvent('fond.deposit_address.changed');
        }
      } catch {
        logEvent('fond.deposit_address.failed');
        return c.json({ error: 'Wallet data is unavailable' }, 503);
      }
      return c.json({ address }, 200);
    });
}
