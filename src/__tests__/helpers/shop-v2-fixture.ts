import { createHmac } from 'node:crypto';
import { vi, type Mock } from 'vitest';
import type { Account } from '@/lib/auth/store';
import { erc20TransferData } from '@/lib/evm-transfer';
import type { OrchestraQuote, OrchestraQuoteRequest } from '@/lib/orchestra';
import { SHOP_ASSETS, SHOP_METHODS } from '@/lib/shop-payment';
import type { ShopPayment, ShopTx } from '@/lib/shop-payment-store';
import { ShopPaymentsV2, type ShopV2Query } from '@/lib/shop-payment-v2';
import { handleShopProofV2 } from '@/lib/shop-proof-v2';
import type { ShopSpark, ShopSparkLookup, ShopSparkTransfer } from '@/lib/shop-spark';
import { claimedSparkDebts, type ShopSparkDebts } from '@/lib/shop-spark-debts';
import {
  ACCOUNT_ID,
  PAYMENT_ID,
  T0,
  harness,
  paymentRow,
  receiptJson,
  transferLog,
  uid,
  type Harness,
} from './shop-proof-fixture';
import { WALLET_PUBKEY } from './wallet-lnurl';

/** Username of the v2 shop. */
export const USER = 'shop';
/** `v2QuoteKey` of the seeded payment, the secret of its scan quotes. */
export const QUOTE_KEY = uid(0x501);

/**
 * A v2 scan quote as the api issues it.
 *
 * @param scanId - Its scan part.
 * @param key - `v2QuoteKey` of the payment.
 * @param paymentId - The payment.
 * @returns The quote.
 */
export function scanQuote(scanId: string, key = QUOTE_KEY, paymentId = PAYMENT_ID): string {
  const issued = `${paymentId}.${scanId}`;
  return `${issued}.${createHmac('sha256', key).update(issued).digest('hex').slice(0, 32)}`;
}

/** Scan part of the scan quote the tests use. */
export const SCAN_ID = uid(0x5a1);
/** A v2 scan quote of the seeded payment. */
export const SCAN_QUOTE = scanQuote(SCAN_ID);
/** A scan quote of another scan of the seeded payment. */
export const OTHER_SCAN_QUOTE = scanQuote(uid(0x5a2));
/** Metadata string of the seeded payment. */
export const METADATA = '[["text/plain","Pay to Corner Shop"]]';
/** BNB Chain RPC endpoint (tokens with 18 decimals). */
export const BSC_RPC = 'https://rpc.bsc.test';
/** A Spark transfer ID. */
export const TRANSFER = '01900000-0000-7000-8000-000000000001';
/** Another Spark transfer ID. */
export const TRANSFER_2 = '01900000-0000-7000-8000-000000000002';

/** The shop account of the v2 tests. */
export const SHOP: Account = {
  id: ACCOUNT_ID,
  username: USER,
  name: 'Corner Shop',
  sparkPubkey: WALLET_PUBKEY,
  sparkPubkeyVerifiedAt: 2,
} as Account;

/** The proof harness with the v2 surface and its fakes. */
export interface V2Harness extends Harness {
  v2: ShopPaymentsV2;
  /** Orchestra route list and quote calls. */
  routes: Mock;
  quote: Mock<(request: OrchestraQuoteRequest) => Promise<unknown>>;
  /** Spark transfers the fake viewer returns, by ID. */
  transfers: Map<string, ShopSparkTransfer>;
  readable: Mock;
  find: Mock<(...args: unknown[]) => Promise<ShopSparkLookup>>;
  /** One read for several transfers; it asks `find` for each. */
  findAll: Mock<ShopSpark['findAll']>;
  /** The event stream of the wallet; it is not open unless a test says so. */
  watch: Mock<ShopSpark['watch']>;
  unwatch: Mock<ShopSpark['unwatch']>;
  /** Which debt of this api a transfer paid; as on a memory boot unless a test says so. */
  debts: Mock<ShopSparkDebts>;
}

/** Rate limit key of the client the requests come from. */
export const CLIENT = 'ip:192.0.2.1';
/** Rate limit key of another client. */
export const OTHER_CLIENT = 'ip:198.51.100.7';

/** A v2 answer. */
export interface V2Answer {
  status: number;
  body: Record<string, unknown>;
}

/**
 * An Orchestra quote that passes every offer check: 1 sat costs 0.001 USD.
 *
 * @param request - The quote request.
 * @param n - Number of the quote (its id and deposit address).
 * @param nowMs - Clock; the quote is valid for two minutes.
 * @param over - Overrides.
 * @returns The quote.
 */
export function orchestraQuote(
  request: OrchestraQuoteRequest,
  n: number,
  nowMs: number,
  over: Partial<OrchestraQuote> = {},
): OrchestraQuote {
  const method = SHOP_METHODS.find((row) => row.sourceChain === request.sourceChain)!;
  const depositAddress = `0x${(0xd0000000 + n).toString(16).padStart(40, '0')}`;
  const amountIn = (BigInt(request.amountSats) * 10n ** BigInt(method.decimals)) / 1000n;
  return {
    quoteId: `oq-${n}`,
    depositAddress,
    amountIn: amountIn.toString(),
    requiredAmountIn: amountIn.toString(),
    maxAcceptedAmountIn: (amountIn + 10n).toString(),
    targetAmountOut: String(request.amountSats),
    expiresAt: new Date(nowMs + 120_000).toISOString(),
    transaction: {
      chainId: method.chainId,
      to: method.contracts[request.sourceAsset],
      data: erc20TransferData(depositAddress, amountIn),
      value: '0',
    },
    ...over,
  };
}

/**
 * Build the proof harness with an Orchestra that quotes every pair, an RPC
 * endpoint for BNB Chain besides Polygon and Ethereum, a fresh USD rate, and
 * a fake Spark viewer.
 *
 * @param options - As for `harness`.
 * @returns The harness.
 */
export function v2Harness(options: { config?: boolean; orchestra?: boolean } = {}): V2Harness {
  const h = harness(options);
  let quotes = 0;
  const routes = vi.fn(async () => ({
    ok: true,
    assets: SHOP_METHODS.flatMap((method) =>
      SHOP_ASSETS.map((asset) => ({
        chain: method.sourceChain,
        asset,
        contractAddress: method.contracts[asset],
        decimals: method.decimals,
        exactOutToLightning: true,
      })),
    ),
    validForMs: 60_000,
  }));
  const quote = vi.fn(async (request: OrchestraQuoteRequest): Promise<unknown> => {
    quotes += 1;
    return { ok: true, quote: orchestraQuote(request, quotes, h.clock.now) };
  });
  Object.assign(h.orchestra, { routes, quote, quoteBudgetLeft: () => 240 });
  Object.assign(h.shop.deps.fxSpot, {
    latest: async () => ({
      asOf: new Date(h.clock.now - 1_000).toISOString(),
      source: 'test',
      rates: { USD: '100000' },
    }),
  });
  (h.shop.deps.config?.evmRpc as Map<number, string> | undefined)?.set(56, BSC_RPC);
  const transfers = new Map<string, ShopSparkTransfer>();
  const readable = vi.fn(async () => true);
  const find = vi.fn(async (...args: unknown[]): Promise<ShopSparkLookup> => {
    const transfer = transfers.get(String(args[1]));
    return transfer === undefined ? { kind: 'not_found' } : { kind: 'found', transfer };
  });
  const findAll = vi.fn<ShopSpark['findAll']>(async (walletPubkey, ids, ...bounds) => {
    const found = new Map<string, ShopSparkLookup>();
    for (const id of ids) {
      found.set(id, await find(walletPubkey, id, ...bounds));
    }
    return found;
  });
  const watch = vi.fn<ShopSpark['watch']>(() => false);
  const unwatch = vi.fn<ShopSpark['unwatch']>();
  const debts = vi.fn<ShopSparkDebts>(claimedSparkDebts);
  const spark = { readable, walletRead: () => undefined, find, findAll, watch, unwatch };
  const v2 = new ShopPaymentsV2(h.shop, spark, debts);
  return { ...h, v2, routes, quote, transfers, readable, find, findAll, watch, unwatch, debts };
}

/**
 * Insert an open payment as this version opens one.
 *
 * @param h - Harness.
 * @param over - Overrides.
 * @returns The row.
 */
export async function open(h: V2Harness, over: Partial<ShopPayment> = {}): Promise<ShopPayment> {
  const row = paymentRow({
    metadata: METADATA,
    walletPubkey: WALLET_PUBKEY,
    v2QuoteKey: QUOTE_KEY,
    nextSettleAt: new Date(T0 + 5_000),
    ...over,
  });
  await h.store.transaction(async (tx) => {
    if (!(await tx.insertPayment(row))) {
      throw new Error('seed payment clashed');
    }
  });
  return row;
}

/**
 * Query values as Hono's `c.req.queries()` returns them.
 *
 * @param values - One value, or several, per key.
 * @returns The query.
 */
export function query(values: Record<string, string | string[]>): ShopV2Query {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      typeof value === 'string' ? [value] : value,
    ]),
  );
}

/**
 * Read an answer.
 *
 * @param response - The response.
 * @returns Status and body.
 */
export async function read(response: Response): Promise<V2Answer> {
  return {
    status: response.status,
    body: JSON.parse(await response.text()) as Record<string, unknown>,
  };
}

/**
 * Call the v2 scan.
 *
 * @param h - Harness.
 * @param values - Query besides `version`.
 * @param account - Shop account.
 * @param client - Rate limit key of the client.
 * @returns The answer.
 */
export async function scan(
  h: V2Harness,
  values: Record<string, string | string[]> = {},
  account: Account = SHOP,
  client: string | null = CLIENT,
): Promise<V2Answer> {
  const asked = query({ version: '2', ...values });
  return read(await h.v2.scan(account, USER, asked, h.clock.now, client));
}

/**
 * Call the v2 callback.
 *
 * @param h - Harness.
 * @param method - Method.
 * @param asset - Asset.
 * @param values - Overrides of the query.
 * @param account - Shop account.
 * @param client - Rate limit key of the client.
 * @returns The answer.
 */
export async function callback(
  h: V2Harness,
  method: string,
  asset: string,
  values: Record<string, string | string[]> = {},
  account: Account = SHOP,
  client: string | null = CLIENT,
): Promise<V2Answer> {
  return read(
    await h.v2.callback(
      account,
      USER,
      query({ version: '2', quote: SCAN_QUOTE, method, asset, ...values }),
      client,
    ),
  );
}

/**
 * Send a proof.
 *
 * @param h - Harness.
 * @param values - Query.
 * @param overLimit - Whether the rate limiter refused the request.
 * @param client - Rate limit key of the client.
 * @returns The answer, or `null` when v1 answers it.
 */
export async function prove(
  h: V2Harness,
  values: Record<string, string | string[]>,
  overLimit = false,
  client: string | null = CLIENT,
): Promise<V2Answer | null> {
  const response = await handleShopProofV2(h.v2, SHOP, query(values), overLimit, client);
  return response === null ? null : read(response);
}

/**
 * Put a Spark transfer on the fake viewer: incoming, 2100 sats, final,
 * created ten seconds after the payment opened.
 *
 * @param h - Harness.
 * @param over - Overrides.
 */
export function sendSpark(h: V2Harness, over: Partial<ShopSparkTransfer> = {}): void {
  const transfer: ShopSparkTransfer = {
    id: TRANSFER,
    incoming: true,
    sparkInvoice: null,
    amountSats: 2100,
    createdAt: new Date(T0 + 10_000),
    state: 'final',
    expiresAt: null,
    ...over,
  };
  h.transfers.set(transfer.id, transfer);
}

/**
 * Answer every receipt read with a successful transfer to the offer of
 * issued EVM details.
 *
 * @param h - Harness.
 * @param quoteId - `quote` of the details.
 * @param hash - Transaction hash.
 * @param amount - Transferred base units (default the offer's `amountIn`).
 */
export async function sendEvm(
  h: V2Harness,
  quoteId: string,
  hash: string,
  amount?: bigint,
): Promise<void> {
  const [offer] = await h.store.transaction((tx) => tx.offersOf(quoteId));
  h.rpc['eth_getTransactionReceipt'] = ([asked]) => ({
    result:
      asked === hash
        ? receiptJson(hash, '0x1', [
            transferLog(
              offer!.tokenAddress,
              offer!.depositAddress,
              amount ?? BigInt(offer!.amountIn),
              3,
            ),
          ])
        : null,
  });
}

/**
 * Replace one row operation in every later transaction.
 *
 * @param h - Harness.
 * @param name - Operation of `ShopTx`.
 * @param hook - Its replacement; it gets the real transaction first.
 */
export function hookTx(
  h: Harness,
  name: keyof ShopTx,
  hook: (tx: ShopTx, ...args: never[]) => Promise<unknown>,
): void {
  const original = h.store.transaction.bind(h.store);
  const hooked = <T>(run: (tx: ShopTx) => Promise<T>): Promise<T> =>
    original((tx) =>
      run(
        new Proxy(tx, {
          get: (target, prop) => {
            if (prop === name) {
              return (...args: never[]) => hook(target, ...args);
            }
            const value = (target as unknown as Record<string | symbol, unknown>)[prop];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
      ),
    );
  vi.spyOn(h.store, 'transaction').mockImplementation(hooked as never);
}

/**
 * The seeded payment as stored now.
 *
 * @param h - Harness.
 * @param id - Payment id.
 * @returns The row.
 */
export async function stored(h: Harness, id: string = PAYMENT_ID): Promise<ShopPayment> {
  return (await h.store.transaction((tx) => tx.getPayment(id)))!;
}
