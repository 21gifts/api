/**
 * OpenCryptoPay v2 of the shop payment (`docs/shop-stablecoin-payment.md`,
 * OpenCryptoPay v2): the scan, the callback, the simplified flow, the payment
 * status, and the v2 error body. It works on the payment rows of
 * `shop-payment.ts` and shares no answer with v1. The proof is in
 * `shop-proof-v2.ts`.
 *
 * The scan answers from the database only; the comparison of a settling Spark
 * transfer that it starts runs outside the request. An Orchestra quote is
 * requested only for the pair a callback names, outside every lock and
 * transaction.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import type { Account } from '@/lib/auth/store';
import { logEvent } from '@/lib/log';
import {
  SHOP_ASSETS,
  SHOP_HISTORY_INTERVAL_MS,
  SHOP_MAX_TIMEOUT_SECONDS,
  SHOP_METHODS,
  btcAmount,
  decimalAmount,
  dfxPaymentStatus,
  isExcludedShopUsername,
  offerUri,
  paymentSeen,
  proofUrl,
  quoteExpiration,
  shopName,
  shopResponse,
  type ShopMethod,
  type ShopPayments,
} from '@/lib/shop-payment';
import type { ShopDetails, ShopOffer, ShopPayment, ShopTx } from '@/lib/shop-payment-store';
import { compareSettlingSpark, confirmSparkTransfers } from '@/lib/shop-proof-v2';
import type { ShopSpark } from '@/lib/shop-spark';
import type { ShopSparkDebts } from '@/lib/shop-spark-debts';
import { compareShopPayment, confirmShopPayment } from '@/lib/shop-status-read';
import { encodeSparkAddress } from '@/lib/spark-address';
import { normalizeUuid } from '@/lib/uuid';

/** Longest `wait` of the status route, in seconds. */
export const SHOP_V2_MAX_WAIT_SECONDS = 25;
/** Budget of the outside calls of one callback, so that it answers below 10 s. */
export const SHOP_V2_CALLBACK_BUDGET_MS = 8_000;
/**
 * How long a callback, a `hex` proof, or a status request without `wait`
 * waits for the comparison of a settling Spark transfer, and that status
 * request for the settlement read; within the budget of the callback, which
 * leaves the rest for its quote.
 */
export const SHOP_V2_COMPARE_WAIT_MS = 4_000;
/** New details are valid for at least this long. */
export const SHOP_V2_MIN_VALIDITY_MS = 30_000;
/**
 * Details one payment may get, over all its scans: per client, so that none
 * takes the others' place, and in total, which bounds the Orchestra quotes and
 * the rows. `local` is Lightning and Spark.
 */
export const SHOP_V2_MAX_DETAILS = {
  evm: { client: 6, total: 30 },
  local: { client: 30, total: 300 },
} as const;
/** `retryAfter` of a refused client, in seconds (the limiter's window). */
export const SHOP_V2_RETRY_SECONDS = 60;
/** `retryAfter` while another payment for the same amount is being confirmed. */
const CONFIRMING_RETRY_SECONDS = 5;

/** Error codes of the v2 text, section 13.2, that this api answers. */
export type ShopV2Code =
  | 'NO_PENDING_PAYMENT'
  | 'UNKNOWN_LINK'
  | 'QUOTE_EXPIRED'
  | 'PAYMENT_NOT_PENDING'
  | 'METHOD_UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'PROOF_REJECTED'
  | 'PROOF_PENDING'
  | 'TEMPORARILY_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

/** HTTP status and default text of each code. */
const CODES: Readonly<Record<ShopV2Code, readonly [status: number, reason: string]>> = {
  NO_PENDING_PAYMENT: [404, 'No pending payment found'],
  UNKNOWN_LINK: [404, 'Payment link not found'],
  QUOTE_EXPIRED: [404, 'Quote expired'],
  PAYMENT_NOT_PENDING: [404, 'Payment is no longer pending'],
  METHOD_UNAVAILABLE: [400, 'This payment method is not available'],
  INVALID_REQUEST: [400, 'Invalid request'],
  PROOF_REJECTED: [400, 'Payment was not accepted'],
  PROOF_PENDING: [503, 'Payment is being confirmed'],
  TEMPORARILY_UNAVAILABLE: [503, 'Temporarily unavailable'],
  RATE_LIMITED: [503, 'Too many requests'],
  INTERNAL_ERROR: [500, 'Internal error'],
};

/** HTTP reason phrase per status the codes use. */
const PHRASES: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  404: 'Not Found',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

/** Optional fields of a v2 error. */
export interface ShopV2ErrorFields {
  /** Text instead of the code's default. */
  reason?: string;
  /** The parameter at fault (`INVALID_REQUEST`). */
  field?: string;
  /** Seconds to wait before a repeat (HTTP 503). */
  retryAfter?: number;
}

/** All values per query key (`c.req.queries()`). */
export type ShopV2Query = Readonly<Record<string, readonly string[] | undefined>>;

/**
 * The v2 error body (section 13.1).
 *
 * @param code - Machine code.
 * @param fields - Text, field at fault, and retry time.
 * @returns The body.
 */
function shopV2ErrorBody(
  code: ShopV2Code,
  fields: ShopV2ErrorFields = {},
): Record<string, unknown> {
  const [statusCode, text] = CODES[code];
  const reason = fields.reason ?? text;
  return {
    version: 2,
    status: 'ERROR',
    code,
    reason,
    statusCode,
    message: reason,
    error: PHRASES[statusCode],
    ...(fields.field === undefined ? {} : { field: fields.field }),
    ...(fields.retryAfter === undefined ? {} : { retryAfter: fields.retryAfter }),
  };
}

/**
 * A v2 error response with the HTTP status of its code.
 *
 * @param code - Machine code.
 * @param fields - Text, field at fault, and retry time.
 * @returns The response.
 */
export function shopV2Error(code: ShopV2Code, fields: ShopV2ErrorFields = {}): Response {
  return shopResponse(shopV2ErrorBody(code, fields), CODES[code][0]);
}

/**
 * Whether a request selects v2: exactly one `version`, with the exact value
 * `2`. Every other request is answered as if `version` were absent.
 *
 * @param query - All query values.
 * @returns `true` for a v2 request.
 */
export function isShopV2(query: ShopV2Query): boolean {
  const values = query['version'];
  return values !== undefined && values.length === 1 && values[0] === '2';
}

/**
 * The first key that appears more than once.
 *
 * @param query - All query values.
 * @param keys - Keys to check, in order.
 * @returns The key, or `null`.
 */
export function repeatedShopV2Key(query: ShopV2Query, keys: readonly string[]): string | null {
  return keys.find((key) => (query[key] ?? []).length > 1) ?? null;
}

/** A method and asset a v2 request named, in registry spelling. */
type ShopV2Choice =
  | { kind: 'lightning'; method: 'Lightning'; asset: 'BTC' }
  | { kind: 'spark'; method: 'Spark'; asset: 'BTC' }
  | { kind: 'evm'; method: string; asset: string; row: ShopMethod };

/** Every choice of the scan, in the order it is listed. */
const CHOICES: readonly ShopV2Choice[] = [
  { kind: 'lightning', method: 'Lightning', asset: 'BTC' },
  { kind: 'spark', method: 'Spark', asset: 'BTC' },
  ...SHOP_METHODS.flatMap((row) =>
    SHOP_ASSETS.map((asset): ShopV2Choice => ({ kind: 'evm', method: row.method, asset, row })),
  ),
];

/**
 * Find a method and asset of the registry, matched without regard to case.
 *
 * @param method - `method` of a request.
 * @param asset - `asset` of a request.
 * @returns The choice, or `null` when this api never offers it.
 */
function shopV2Choice(method: string, asset: string): ShopV2Choice | null {
  return (
    CHOICES.find(
      (row) =>
        row.method.toLowerCase() === method.toLowerCase() &&
        row.asset.toLowerCase() === asset.toLowerCase(),
    ) ?? null
  );
}

/** Proof kinds per choice (`methods[].proofKinds` and `proof.accepts`). */
const SHOP_V2_PROOF_KINDS: Readonly<Record<ShopV2Choice['kind'], readonly string[]>> = {
  lightning: [],
  spark: ['tx'],
  evm: ['tx', 'hex', 'userOp'],
};

/**
 * The answer to a path without a route. A v2 request gets `UNKNOWN_LINK`
 * (section 7.4: also a URL of the host that is no payment link), every other
 * request the plain text of the framework.
 *
 * @param c - Request context.
 * @returns The 404 response.
 */
export function shopNotFound(c: Context): Response {
  return isShopV2(c.req.queries()) ? shopV2Error('UNKNOWN_LINK') : c.text('404 Not Found', 404);
}

/** The parts of a v2 scan quote. */
interface ScanQuote {
  /** The payment. */
  paymentId: string;
  /** The random UUID of one pay request answer. */
  scanId: string;
  /** What proves that this api issued both, 32 hex digits. */
  code: string;
}

/**
 * The authentication code of a scan quote. Its key is stored with the payment
 * and is in no answer, so every container can check a quote no one stored.
 *
 * @param key - {@link ShopPayment.v2QuoteKey}.
 * @param paymentId - Payment id.
 * @param scanId - The scan.
 * @returns The first 128 bits of the HMAC-SHA-256, as 32 hex digits.
 */
function scanQuoteCode(key: string, paymentId: string, scanId: string): string {
  return createHmac('sha256', key).update(`${paymentId}.${scanId}`).digest('hex').slice(0, 32);
}

/**
 * Read a v2 scan quote, `<payment>.<scan>.<code>`. Every pay request answer
 * makes up its own scan part, so each has its own `quote.id` and its own
 * details, and the scan stays a pure read.
 *
 * @param raw - `quote` of a callback.
 * @returns Its parts, not verified yet, or `null` when it is no scan quote.
 */
function parseScanQuote(raw: string): ScanQuote | null {
  const [payment = '', scan = '', code = '', ...rest] = raw.split('.');
  const paymentId = normalizeUuid(payment);
  const scanId = normalizeUuid(scan);
  return paymentId !== null && scanId !== null && /^[0-9a-f]{32}$/.test(code) && rest.length === 0
    ? { paymentId, scanId, code }
    : null;
}

/**
 * Whether this api issued a scan quote for a payment.
 *
 * @param payment - The payment the quote names.
 * @param quote - The parts of the quote.
 * @returns `true` when its code is the payment's.
 */
function isIssuedScanQuote(payment: ShopPayment, quote: ScanQuote): boolean {
  return (
    payment.v2QuoteKey !== null &&
    timingSafeEqual(
      Buffer.from(scanQuoteCode(payment.v2QuoteKey, payment.id, quote.scanId)),
      Buffer.from(quote.code),
    )
  );
}

/** Outcome of issuing or repeating details. */
type DetailsResult =
  | { kind: 'details'; payment: ShopPayment; details: ShopDetails; offer: ShopOffer | null }
  | { kind: 'error'; code: ShopV2Code; retryAfter?: number };

/** Details that are being issued and are not stored yet; they count against the limits. */
interface PendingDetails {
  paymentId: string;
  method: string;
  clientRef: string;
}

/**
 * The limit a method counts against.
 *
 * @param method - Method name as the registry writes it.
 * @returns The key of {@link SHOP_V2_MAX_DETAILS}.
 */
function limitOf(method: string): keyof typeof SHOP_V2_MAX_DETAILS {
  return SHOP_METHODS.some((row) => row.method === method) ? 'evm' : 'local';
}

/**
 * Whether a payment has no place left for one more set of details.
 *
 * @param issued - Its details, stored and being issued.
 * @param method - The method asked for.
 * @param clientRef - The client that asks.
 * @returns `true` when the client's limit or the payment's is reached.
 */
function detailsLimitReached(
  issued: readonly Pick<ShopDetails, 'method' | 'clientRef'>[],
  method: string,
  clientRef: string,
): boolean {
  const counted = issued.filter((row) => limitOf(row.method) === limitOf(method));
  const own = counted.filter((row) => row.clientRef === clientRef);
  const { client, total } = SHOP_V2_MAX_DETAILS[limitOf(method)];
  return counted.length >= total || own.length >= client;
}

/**
 * `RATE_LIMITED` until the payment's window ends: nothing frees a place earlier.
 *
 * @param payment - The payment.
 * @param nowMs - Clock.
 * @returns The error.
 */
function detailsLimited(payment: ShopPayment, nowMs: number): DetailsResult {
  const retryAfter = Math.ceil((payment.windowEndsAt.getTime() - nowMs) / 1000);
  return { kind: 'error', code: 'RATE_LIMITED', retryAfter };
}

/** Thrown out of the insert when the deposit address belongs to another offer. */
class SharedDepositError extends Error {}

/** The price as the v2 answers name it. */
interface ShopPrice {
  asset: string;
  /** Without trailing zeros, as the v2 text asks. */
  amount: string;
  /** The figure typed at the till, unchanged (`12.00`); only for a price in fiat. */
  typedAmount?: string;
}

/** OpenCryptoPay v2 over the shop payment service: one instance per process. */
export class ShopPaymentsV2 {
  /** The shop payment service whose payments v2 serves. */
  readonly shop: ShopPayments;
  /** Spark reads of the shop's wallet. */
  readonly spark: ShopSpark;
  /** Says whether a transfer paid a Spark invoice, before a proof of it is accepted. */
  readonly sparkDebts: ShopSparkDebts;
  /** Details being issued, by payment, scan, method, and asset; a second callback joins. */
  readonly #issuing = new Map<string, Promise<DetailsResult>>();
  /** Details on their way to the store, counted so that parallel callbacks keep the limits. */
  readonly #pending = new Set<PendingDetails>();

  /**
   * Bind the v2 surface to a service.
   *
   * @param shop - Shop payment service.
   * @param spark - Spark reads.
   * @param sparkDebts - Check of a transfer against the api's Spark invoices.
   */
  constructor(shop: ShopPayments, spark: ShopSpark, sparkDebts: ShopSparkDebts) {
    this.shop = shop;
    this.spark = spark;
    this.sparkDebts = sparkDebts;
  }

  /**
   * What the limits per payment and client count a client by: its rate limit
   * key as an HMAC under the payment's secret, so no address is stored.
   *
   * @param payment - The payment, with its scan quote key.
   * @param clientKey - `clientRateLimitKey` of the request; all requests
   *   without a key count as one client.
   * @returns 32 hex digits.
   */
  clientRef(payment: ShopPayment, clientKey: string | null): string {
    return createHmac('sha256', String(payment.v2QuoteKey))
      .update(`client.${clientKey}`)
      .digest('hex')
      .slice(0, 32);
  }

  /**
   * `GET /.well-known/lnurlp/:username?version=2` after the username, wallet,
   * and rate limit checks: the pay request of the open payment, the details
   * of the simplified flow when `method` or `asset` is present, or
   * `NO_PENDING_PAYMENT` after the wait of `timeout`. The parameters of the
   * simplified flow are checked before the wait (section 9).
   *
   * The api answers below the origin of `PUBLIC_BASE_URL` and is reached
   * through a proxy, so it cannot see the requested host. Every published pay
   * URL has that origin, as the callback, proof, and status URLs have.
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param query - All query values.
   * @param arrivedMs - When the request arrived.
   * @param clientKey - `clientRateLimitKey` of the request.
   * @returns The response.
   */
  async scan(
    account: Account,
    username: string,
    query: ShopV2Query,
    arrivedMs: number,
    clientKey: string | null,
  ): Promise<Response> {
    const choice =
      query['method'] === undefined && query['asset'] === undefined
        ? null
        : this.#choiceOf(query, []);
    if (choice instanceof Response) {
      return choice;
    }
    const payment = isExcludedShopUsername(username)
      ? null
      : await this.#awaitPayment(account, username, query, arrivedMs);
    const name = shopName(account, username);
    if (payment === null) {
      return shopResponse(
        {
          ...shopV2ErrorBody('NO_PENDING_PAYMENT'),
          id: username,
          displayName: name,
          standard: 'OpenCryptoPay',
          possibleStandards: ['OpenCryptoPay'],
          recipient: { name },
        },
        404,
      );
    }
    if (choice !== null) {
      // A repeat gets the same details, so the simplified flow is one scan.
      const clientRef = this.clientRef(payment, clientKey);
      return this.#answer(account, username, payment, payment.id, choice.found, clientRef, true);
    }
    // Outside this request: the answer below waits for no Spark call.
    void compareSettlingSpark(this, payment.id, 0);
    return shopResponse(await this.#payRequest(account, username, payment), 200);
  }

  /**
   * `GET /lnurlp/cb/:username?version=2`, checked in the order of section 8.2.
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param query - All query values.
   * @param clientKey - `clientRateLimitKey` of the request.
   * @returns The transaction details or an error.
   */
  async callback(
    account: Account,
    username: string,
    query: ShopV2Query,
    clientKey: string | null,
  ): Promise<Response> {
    const choice = this.#choiceOf(query, ['quote']);
    if (choice instanceof Response) {
      return choice;
    }
    const quote = parseScanQuote(query['quote']![0]!);
    const payment =
      quote === null
        ? null
        : await this.shop.store.transaction((tx) => tx.getPayment(quote.paymentId));
    if (
      quote === null ||
      payment === null ||
      !isIssuedScanQuote(payment, quote) ||
      payment.accountId !== account.id ||
      payment.windowEndsAt.getTime() <= this.shop.deps.now()
    ) {
      return shopV2Error('QUOTE_EXPIRED');
    }
    const clientRef = this.clientRef(payment, clientKey);
    return this.#answer(account, username, payment, quote.scanId, choice.found, clientRef, false);
  }

  /**
   * Compare a pending payment with its sources for an open page, because an
   * event can be lost: the LNURL server for the settlement, Orchestra for its
   * orders, and the Spark network for its undecided transfers. What a read
   * changes raises the payment's signal. Never rejects.
   *
   * @param paymentId - The payment.
   * @param signal - Aborted when the page left.
   * @returns Resolves once every source answered, however long that takes, or
   *   soon after the abort.
   */
  async confirmSources(paymentId: string, signal: AbortSignal): Promise<void> {
    await Promise.all([
      confirmShopPayment(this.shop, paymentId, signal),
      confirmSparkTransfers(this, paymentId, signal),
    ]);
  }

  /**
   * `GET /lnurlp/status/:payment`: the payment's status, held up to `wait`
   * seconds (at most 25) while it is `Pending`. A committed change of any container wakes
   * the request; the read at the end of the wait covers a lost notification.
   * Once per request the sources of a pending payment are asked, because an
   * event can be lost: the LNURL server for the settlement, Orchestra for the
   * order, and the Spark network for a settling transfer. Without `wait` that
   * is before the answer, else during the hold, which a result wakes.
   *
   * @param rawPayment - Path parameter.
   * @param query - All query values.
   * @returns The status or an error.
   */
  async status(rawPayment: string, query: ShopV2Query): Promise<Response> {
    const values = query['wait'] ?? ['0'];
    const wait = values[0]!;
    if (values.length !== 1 || !/^[0-9]+$/.test(wait)) {
      return shopV2Error('INVALID_REQUEST', { field: 'wait' });
    }
    const paymentId = normalizeUuid(rawPayment);
    if (paymentId === null) {
      return shopV2Error('UNKNOWN_LINK');
    }
    const waitMs = Math.min(Number(wait), SHOP_V2_MAX_WAIT_SECONDS) * 1000;
    const compareMs = waitMs === 0 ? SHOP_V2_COMPARE_WAIT_MS : 0;
    const compared = Promise.all([
      compareShopPayment(this.shop, paymentId, compareMs),
      compareSettlingSpark(this, paymentId, compareMs),
    ]);
    if (waitMs === 0) {
      await compared;
    }
    const status = await this.#held(
      paymentId,
      waitMs,
      async () => {
        const payment = await this.shop.store.transaction((tx) => tx.getPayment(paymentId));
        return payment === null ? 'unknown' : dfxPaymentStatus(payment);
      },
      (value) => value !== 'Pending',
    );
    return status === 'unknown'
      ? shopV2Error('UNKNOWN_LINK')
      : shopResponse({ version: 2, status }, 200);
  }

  /**
   * Read a value and, while it is not final, wait for the signal of `key` and
   * read again until `waitMs` have passed. The subscription starts before the
   * first read, so no change between a read and its wait is missed.
   *
   * @param key - Payment id or account id.
   * @param waitMs - Longest hold.
   * @param read - Reads the value.
   * @param final - Whether the value ends the hold.
   * @returns The last value read.
   */
  async #held<T>(
    key: string,
    waitMs: number,
    read: () => Promise<T>,
    final: (value: T) => boolean,
  ): Promise<T> {
    const { now } = this.shop.deps;
    const endMs = now() + waitMs;
    const changes = this.shop.store.signal.subscribe(key);
    try {
      let value = await read();
      while (!final(value) && now() < endMs) {
        const changed = await changes.wait(endMs - now());
        value = await read();
        if (!changed) {
          break;
        }
      }
      return value;
    } finally {
      changes.close();
    }
  }

  /**
   * The account's open payment, waited for up to `timeout` seconds. A pending
   * till charge without a payment starts or joins its creation in the
   * background.
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param query - All query values (`timeout`).
   * @param arrivedMs - When the request arrived.
   * @returns The payment with its scan quote key, or `null`.
   */
  async #awaitPayment(
    account: Account,
    username: string,
    query: ShopV2Query,
    arrivedMs: number,
  ): Promise<ShopPayment | null> {
    const raw = query['timeout'];
    const seconds = raw?.length === 1 && /^[0-9]+$/.test(raw[0]!) ? Number(raw[0]) : 0;
    const waitMs = Math.min(seconds, SHOP_MAX_TIMEOUT_SECONDS) * 1000;
    const read = (): Promise<ShopPayment | null> => this.#openPayment(account, username, arrivedMs);
    if (waitMs === 0) {
      return read();
    }
    const release = this.shop.takeWaitingPlace();
    if (release === null) {
      return read();
    }
    try {
      return await this.#held(account.id, waitMs, read, (payment) => payment !== null);
    } finally {
      release();
    }
  }

  /**
   * One read of the account's open payment. A payment opened by an earlier
   * version gets its scan quote key here, once, under its row lock.
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param arrivedMs - When the request arrived (a creation counts from here).
   * @returns The payment, or `null` when nothing is pending.
   */
  async #openPayment(
    account: Account,
    username: string,
    arrivedMs: number,
  ): Promise<ShopPayment | null> {
    const found = await this.shop.store.transaction(async (tx) => {
      const nowMs = this.shop.deps.now();
      const open = await tx.openPayment(account.id);
      if (open !== null && nowMs < open.windowEndsAt.getTime()) {
        if (open.v2QuoteKey !== null) {
          return { payment: open };
        }
        const locked = await tx.lockPayment(open.id);
        return {
          payment:
            locked === null || locked.v2QuoteKey !== null
              ? locked
              : await tx.updatePayment(locked.id, {}, { v2QuoteKey: this.shop.newId() }),
        };
      }
      const charge = await tx.pendingCharge(account.id, nowMs);
      return {
        payment: null,
        charge: charge !== null && (await tx.paymentForCharge(charge.id)) === null ? charge : null,
      };
    });
    if (found.charge !== undefined && found.charge !== null) {
      // The creation logs its own failure; the payment's insert raises the signal.
      void this.shop
        .createForCharge(account, username, found.charge, arrivedMs)
        .catch(() => undefined);
    }
    return found.payment;
  }

  /**
   * The method and asset of a callback or a simplified-flow request.
   *
   * @param query - All query values.
   * @param required - Further required keys, checked first.
   * @returns The choice (`found` is `null` when this api never offers it), or
   *   the `INVALID_REQUEST` answer.
   */
  #choiceOf(
    query: ShopV2Query,
    required: readonly string[],
  ): Response | { found: ShopV2Choice | null } {
    const keys = [...required, 'method', 'asset'];
    const field =
      repeatedShopV2Key(query, [...keys, 'payerdata']) ??
      keys.find((key) => (query[key]?.[0] ?? '') === '');
    if (field !== undefined) {
      return shopV2Error('INVALID_REQUEST', { field });
    }
    return { found: shopV2Choice(query['method']![0]!, query['asset']![0]!) };
  }

  /**
   * Whether a choice can be paid for this payment, from local configuration
   * and stored data only.
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param payment - The payment.
   * @param choice - Method and asset.
   * @returns `available` of the method.
   */
  async #available(
    account: Account,
    username: string,
    payment: ShopPayment,
    choice: ShopV2Choice,
  ): Promise<boolean> {
    switch (choice.kind) {
      case 'lightning':
        // Without the stored metadata the invoice's description hash cannot be served.
        return payment.metadata !== null;
      case 'spark':
        return (
          payment.walletPubkey !== null &&
          payment.walletPubkey === account.sparkPubkey &&
          (await this.spark.readable(payment.walletPubkey))
        );
      case 'evm':
        return (
          this.shop.offersStablecoins(username) &&
          this.shop.deps.config?.evmRpc.has(choice.row.chainId) === true
        );
    }
  }

  /**
   * The price of a payment: the currency and figure typed at the till, or the
   * sats of a payment without one.
   *
   * @param payment - The payment.
   * @returns `requestedAmount` of the scan and of the details.
   */
  async #price(payment: ShopPayment): Promise<ShopPrice> {
    const { posChargeId } = payment;
    const charge =
      posChargeId === null
        ? null
        : await this.shop.store.transaction((tx) => tx.getCharge(posChargeId));
    const currency = charge?.amountCurrency ?? null;
    const typed = charge?.amountText ?? null;
    return currency === null || typed === null
      ? { asset: 'BTC', amount: btcAmount(payment.amountSats) }
      : {
          asset: currency,
          amount: typed.includes('.') ? typed.replace(/\.?0+$/, '') : typed,
          typedAmount: typed,
        };
  }

  /**
   * The v2 pay request (section 7.2). A price in fiat is named as it was typed
   * at the till; no method carries an amount then, and the sats come with the
   * details (section 7.3).
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param payment - The open payment, with its scan quote key.
   * @returns The body.
   */
  async #payRequest(
    account: Account,
    username: string,
    payment: ShopPayment,
  ): Promise<Record<string, unknown>> {
    const name = shopName(account, username);
    const price = await this.#price(payment);
    const isBtcPrice = price.typedAmount === undefined;
    const methods: {
      method: string;
      available: boolean;
      proofKinds: readonly string[];
      assets: { asset: string; amount?: string }[];
    }[] = [];
    for (const choice of CHOICES) {
      const last = methods[methods.length - 1];
      if (last?.method === choice.method) {
        if (last.available) {
          last.assets.push({ asset: choice.asset });
        }
        continue;
      }
      const available = await this.#available(account, username, payment, choice);
      methods.push({
        method: choice.method,
        available,
        proofKinds: SHOP_V2_PROOF_KINDS[choice.kind],
        assets: available
          ? [
              {
                asset: choice.asset,
                ...(choice.kind !== 'evm' && isBtcPrice ? { amount: price.amount } : {}),
              },
            ]
          : [],
      });
    }
    const millisats = payment.amountSats * 1000;
    const scanId = this.shop.newId();
    return {
      version: 2,
      id: username,
      tag: 'payRequest',
      callback: `${this.shop.deps.lnurlServer.publicBaseUrl}/lnurlp/cb/${username}`,
      ...(payment.metadata !== null && isBtcPrice
        ? { minSendable: millisats, maxSendable: millisats }
        : {}),
      metadata: this.#metadata(payment, name),
      displayName: name,
      standard: 'OpenCryptoPay',
      possibleStandards: ['OpenCryptoPay'],
      recipient: { name },
      quote: {
        id: `${payment.id}.${scanId}.${scanQuoteCode(payment.v2QuoteKey!, payment.id, scanId)}`,
        expiration: payment.windowEndsAt.toISOString(),
        payment: payment.id,
      },
      requestedAmount: price,
      methods,
    };
  }

  /**
   * The payment's `metadata`: the string its BOLT11 commits to, or one built
   * from the shop name for a payment opened before that string was stored.
   *
   * @param payment - The payment.
   * @param name - Shop name.
   * @returns The metadata string.
   */
  #metadata(payment: ShopPayment, name: string): string {
    return payment.metadata ?? JSON.stringify([['text/plain', name]]);
  }

  /**
   * Issue or repeat the details of a choice and write the answer.
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param payment - The payment the quote belongs to.
   * @param scanId - The scan the details belong to.
   * @param choice - Method and asset, or `null` when never offered.
   * @param clientRef - The client that asks.
   * @param simplified - Whether the simplified flow asked (it adds
   *   `displayName` and `metadata`).
   * @returns The response.
   */
  async #answer(
    account: Account,
    username: string,
    payment: ShopPayment,
    scanId: string,
    choice: ShopV2Choice | null,
    clientRef: string,
    simplified: boolean,
  ): Promise<Response> {
    const key = `${payment.id}|${scanId}|${choice?.method ?? ''}|${choice?.asset ?? ''}`;
    let run = this.#issuing.get(key);
    if (run === undefined) {
      run = this.#issue(account, username, payment.id, scanId, choice, clientRef).finally(() => {
        this.#issuing.delete(key);
      });
      this.#issuing.set(key, run);
    }
    const result = await run;
    if (result.kind === 'error') {
      return shopV2Error(
        result.code,
        result.retryAfter === undefined ? {} : { retryAfter: result.retryAfter },
      );
    }
    const name = shopName(account, username);
    return shopResponse(
      {
        ...this.#detailsBody(username, result),
        // Beyond section 8.3: a payer of the simplified flow saw no scan.
        requestedAmount: await this.#price(result.payment),
        ...(simplified
          ? { displayName: name, metadata: this.#metadata(result.payment, name) }
          : {}),
      },
      200,
    );
  }

  /**
   * The transaction details (section 8.3).
   *
   * @param username - Shop username.
   * @param result - Payment, details, and the offer of an EVM method.
   * @returns The body.
   */
  #detailsBody(
    username: string,
    result: Extract<DetailsResult, { kind: 'details' }>,
  ): Record<string, unknown> {
    const { payment, details, offer } = result;
    const { publicBaseUrl } = this.shop.deps.lnurlServer;
    const common = {
      version: 2,
      quote: details.id,
      method: details.method,
      asset: details.asset,
      expiryDate: details.expiresAt.toISOString(),
      statusUrl: `${publicBaseUrl}/lnurlp/status/${payment.id}`,
    };
    const amount = btcAmount(payment.amountSats);
    if (details.method === 'Lightning') {
      return { ...common, amount, minFee: 0, pr: payment.bolt11, proof: null };
    }
    const url = proofUrl(publicBaseUrl, username);
    if (offer === null) {
      return {
        ...common,
        amount,
        minFee: 0,
        uri: `spark:${encodeSparkAddress(payment.walletPubkey!)}?amount=${amount}`,
        proof: { url, accepts: SHOP_V2_PROOF_KINDS.spark },
        hint: 'Send exactly this amount to the Spark address of the URI, then send the transfer ID as tx to the proof URL.',
      };
    }
    return {
      ...common,
      amount: decimalAmount(BigInt(offer.amountIn), offer.decimals),
      minFee: Number(offer.minFee),
      uri: offerUri(offer),
      proof: { url, accepts: SHOP_V2_PROOF_KINDS.evm },
      hint: 'Pay the URI, then send the transaction hash as tx, the signed raw transaction as hex, or the user-operation hash as userOp to the proof URL.',
    };
  }

  /**
   * What the stored rows decide about a callback: an error, the details that
   * are still valid, or `null` when new ones may be issued.
   *
   * @param tx - Transaction.
   * @param payment - The payment as read in this transaction.
   * @param scanId - The scan the details belong to.
   * @param choice - Method and asset, or `null` when never offered.
   * @param nowMs - Clock.
   * @returns The outcome, or `null`.
   */
  async #stored(
    tx: ShopTx,
    payment: ShopPayment | null,
    scanId: string,
    choice: ShopV2Choice | null,
    nowMs: number,
  ): Promise<DetailsResult | null> {
    if (payment === null || payment.status !== 'open' || payment.windowEndsAt.getTime() <= nowMs) {
      return { kind: 'error', code: 'PAYMENT_NOT_PENDING' };
    }
    if (await paymentSeen(tx, payment.id)) {
      return {
        kind: 'error',
        code: 'TEMPORARILY_UNAVAILABLE',
        retryAfter: CONFIRMING_RETRY_SECONDS,
      };
    }
    if (choice === null) {
      return { kind: 'error', code: 'METHOD_UNAVAILABLE' };
    }
    const details = (await tx.detailsOf(payment.id)).find(
      (row) =>
        row.closedAt === null &&
        row.scanId === scanId &&
        row.method === choice.method &&
        row.asset === choice.asset &&
        row.expiresAt.getTime() > nowMs,
    );
    if (details === undefined) {
      return null;
    }
    const [offer] = await tx.offersOf(details.id);
    return { kind: 'details', payment, details, offer: offer ?? null };
  }

  /**
   * Repeat the valid details of a choice or issue new ones. The Orchestra
   * quote is requested between two short transactions; the second one decides
   * under the payment row lock, so two containers issue one set of details and
   * keep the limits. The check before it, with the details this container is
   * issuing, keeps a refused callback away from Orchestra. When a settling
   * Spark transfer holds the details back, it is compared with the Spark
   * network first, and the rows are read once more.
   *
   * @param account - Shop account.
   * @param username - Its username.
   * @param paymentId - Payment id.
   * @param scanId - The scan the details belong to.
   * @param choice - Method and asset, or `null` when never offered.
   * @param clientRef - The client that asks.
   * @returns The details or an error.
   */
  async #issue(
    account: Account,
    username: string,
    paymentId: string,
    scanId: string,
    choice: ShopV2Choice | null,
    clientRef: string,
  ): Promise<DetailsResult> {
    const startMs = this.shop.deps.now();
    const read = (): Promise<{
      payment: ShopPayment | null;
      issued: ShopDetails[];
      stored: DetailsResult | null;
    }> =>
      this.shop.store.transaction(async (tx) => {
        const payment = await tx.getPayment(paymentId);
        return {
          payment,
          issued: await tx.detailsOf(paymentId),
          stored: await this.#stored(tx, payment, scanId, choice, this.shop.deps.now()),
        };
      });
    let first = await read();
    if (first.stored?.kind === 'error' && first.stored.code === 'TEMPORARILY_UNAVAILABLE') {
      await compareSettlingSpark(this, paymentId, SHOP_V2_COMPARE_WAIT_MS);
      first = await read();
    }
    const { payment } = first;
    if (first.stored?.kind === 'error') {
      return first.stored;
    }
    /* v8 ignore next 3 -- both are an error of the stored rows */
    if (payment === null || choice === null) {
      return { kind: 'error', code: 'PAYMENT_NOT_PENDING' };
    }
    // Spark details are repeated only while a payment to them can be confirmed:
    // not once the shop has another wallet or the viewer cannot read this one.
    if (
      first.stored !== null &&
      (choice.kind !== 'spark' || (await this.#available(account, username, payment, choice)))
    ) {
      return first.stored;
    }
    const windowLeftMs = payment.windowEndsAt.getTime() - startMs;
    if (windowLeftMs < SHOP_V2_MIN_VALIDITY_MS) {
      return { kind: 'error', code: 'PAYMENT_NOT_PENDING' };
    }
    if (!(await this.#available(account, username, payment, choice))) {
      return { kind: 'error', code: 'METHOD_UNAVAILABLE' };
    }
    const pending = [...this.#pending].filter((row) => row.paymentId === paymentId);
    if (detailsLimitReached([...first.issued, ...pending], choice.method, clientRef)) {
      return detailsLimited(payment, startMs);
    }
    const place: PendingDetails = { paymentId, method: choice.method, clientRef };
    this.#pending.add(place);
    try {
      return await this.#request(payment, scanId, choice, clientRef, startMs);
    } finally {
      this.#pending.delete(place);
    }
  }

  /**
   * Request what new details need and store them.
   *
   * @param payment - The payment.
   * @param scanId - The scan the details belong to.
   * @param choice - Method and asset.
   * @param clientRef - The client that asks.
   * @param startMs - When the callback started; its budget counts from here.
   * @returns The details or an error.
   */
  async #request(
    payment: ShopPayment,
    scanId: string,
    choice: ShopV2Choice,
    clientRef: string,
    startMs: number,
  ): Promise<DetailsResult> {
    let offer: ShopOffer | null = null;
    let expiresAt = payment.windowEndsAt;
    if (choice.kind === 'evm') {
      offer = await this.shop.offerForPair(
        payment,
        choice.method,
        choice.asset,
        startMs + SHOP_V2_CALLBACK_BUDGET_MS,
      );
      if (offer === null) {
        return { kind: 'error', code: 'METHOD_UNAVAILABLE' };
      }
      expiresAt = quoteExpiration(payment.windowEndsAt, [offer]);
    } else if (choice.kind === 'lightning') {
      expiresAt = new Date(
        Math.min(payment.windowEndsAt.getTime(), payment.bolt11ExpiresAt.getTime()),
      );
    }
    try {
      return await this.#insert(payment.id, scanId, choice, clientRef, offer, expiresAt);
    } catch (error) {
      if (!(error instanceof SharedDepositError)) {
        throw error;
      }
      logEvent('shop.alert.shared_deposit_address', {
        paymentId: payment.id,
        method: choice.method,
        asset: choice.asset,
      });
      return { kind: 'error', code: 'METHOD_UNAVAILABLE' };
    }
  }

  /**
   * Store new details under the payment row lock, or answer what another
   * callback stored meanwhile.
   *
   * @param paymentId - Payment id.
   * @param scanId - The scan the details belong to.
   * @param choice - Method and asset.
   * @param clientRef - The client that asks.
   * @param offer - The Orchestra offer of an EVM method.
   * @param expiresAt - `expiryDate`.
   * @returns The details or an error.
   * @throws SharedDepositError when the deposit address is already used.
   */
  #insert(
    paymentId: string,
    scanId: string,
    choice: ShopV2Choice,
    clientRef: string,
    offer: ShopOffer | null,
    expiresAt: Date,
  ): Promise<DetailsResult> {
    return this.shop.store.transaction(async (tx): Promise<DetailsResult> => {
      const payment = await tx.lockPayment(paymentId);
      const nowMs = this.shop.deps.now();
      const stored = await this.#stored(tx, payment, scanId, choice, nowMs);
      if (stored !== null) {
        return stored;
      }
      /* v8 ignore next 3 -- a missing payment is an error of the stored rows */
      if (payment === null) {
        return { kind: 'error', code: 'PAYMENT_NOT_PENDING' };
      }
      if (expiresAt.getTime() - nowMs < SHOP_V2_MIN_VALIDITY_MS) {
        return {
          kind: 'error',
          code:
            payment.windowEndsAt.getTime() - nowMs < SHOP_V2_MIN_VALIDITY_MS
              ? 'PAYMENT_NOT_PENDING'
              : 'METHOD_UNAVAILABLE',
        };
      }
      const issued = await tx.detailsOf(paymentId);
      if (detailsLimitReached(issued, choice.method, clientRef)) {
        return detailsLimited(payment, nowMs);
      }
      for (const row of issued) {
        if (
          row.closedAt === null &&
          row.scanId === scanId &&
          row.method === choice.method &&
          row.asset === choice.asset
        ) {
          await tx.closeDetails(row.id, nowMs);
        }
      }
      const details: ShopDetails = {
        id: this.shop.newId(),
        paymentId,
        scanId,
        method: choice.method,
        asset: choice.asset,
        expiresAt,
        createdAt: new Date(nowMs),
        closedAt: null,
        clientRef,
      };
      /* v8 ignore next 3 -- the payment row is locked and its open details were just closed */
      if (!(await tx.insertDetails(details))) {
        throw new Error('shop details insert lost under the payment lock');
      }
      if (offer === null) {
        logEvent('shop.details.issued', { paymentId, quoteId: details.id, method: choice.method });
        return { kind: 'details', payment, details, offer: null };
      }
      const [inserted] = await tx.insertOffers([
        { ...offer, quoteId: details.id, detailIssuedAt: new Date(nowMs) },
      ]);
      if (inserted === undefined) {
        throw new SharedDepositError();
      }
      if (payment.nextHistoryAt === null) {
        await tx.updatePayment(
          paymentId,
          {},
          { nextHistoryAt: new Date(nowMs + SHOP_HISTORY_INTERVAL_MS) },
        );
      }
      logEvent('shop.details.issued', {
        paymentId,
        quoteId: details.id,
        offerId: inserted.id,
        providerRef: inserted.providerRef,
        method: choice.method,
        asset: choice.asset,
      });
      return { kind: 'details', payment, details, offer: inserted };
    });
  }
}
