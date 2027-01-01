/**
 * The world a conformance case runs in: this api's pay-link and callback
 * routes over in-memory stores, a till charge opened as `POST /pos` opens
 * it, and fakes of the LNURL server, the EVM nodes, Orchestra, and the Spark
 * viewer. Everything runs on Vitest's fake clock; nothing leaves the process.
 */

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { vi } from 'vitest';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { InMemoryAuthStore } from '@/lib/auth/store';
import { decodeBolt11 } from '@/lib/bolt11';
import { resolveTrustedProxies } from '@/lib/client-address';
import type { FxSpotStore } from '@/lib/fx-spot-store';
import type { OrchestraClient, OrchestraQuoteRequest } from '@/lib/orchestra';
import { POS_CHARGE_TTL_MS } from '@/lib/pos-charge';
import { InMemoryPosStore } from '@/lib/pos-store';
import { SHOP_ASSETS, SHOP_METHODS, ShopPayments } from '@/lib/shop-payment';
import { InMemoryShopPaymentStore, type ShopAsset } from '@/lib/shop-payment-store';
import { ShopPaymentsV2, shopNotFound } from '@/lib/shop-payment-v2';
import { runShopPaymentTick } from '@/lib/shop-payment-worker';
import type { ShopSpark, ShopSparkLookup, ShopSparkTransfer } from '@/lib/shop-spark';
import { claimedSparkDebts } from '@/lib/shop-spark-debts';
import { lnurlServerRoutes } from '@/routes/lnurl-server';
import { wellKnownRoutes } from '@/routes/well-known';
import {
  receiptJson,
  signedTransfer,
  T0,
  transferLog,
  userOpReceiptJson,
} from '@/__tests__/helpers/shop-proof-fixture';
import { orchestraQuote } from '@/__tests__/helpers/shop-v2-fixture';
import { LNURL_SERVER, createWalletAccount } from '@/__tests__/helpers/wallet-lnurl';
import { mintBolt11 } from '../../../e2e/shop-payment/stand-ins/bolt11';
import type { CaseWorld, Vars } from './runner';

/** The EVM pair a run uses for `evm-token` and `onchain-v1`. */
export interface EvmPair {
  method: string;
  asset: ShopAsset;
}

const SHOP_ID = '00000000-0000-4000-8000-0000000000a1';
const IDLE_ID = '00000000-0000-4000-8000-0000000000a2';
const SATS = 2100;
const METADATA = '[["text/plain","Pay to Corner Shop"]]';
const REFUND = `0x${'99'.repeat(20)}`;
/** Chains with an RPC endpoint; the other methods are listed as not available. */
const RPC_CHAINS = [1, 56, 137];
const WATCHER_MS = 5_000;
const ORIGIN = LNURL_SERVER.publicBaseUrl;
const TRUSTED = resolveTrustedProxies({});

const realImmediate = setImmediate;

/** Let queued work run without moving the fake clock. */
async function turns(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolve) => {
      realImmediate(resolve);
    });
  }
}

/** Await work that sleeps on the fake clock, moving the clock from timer to timer. */
async function drive<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const settled = (): void => {
    done = true;
  };
  work.then(settled, settled);
  for (let i = 0; i < 2_000; i += 1) {
    await turns();
    if (done) {
      return work;
    }
    await vi.advanceTimersToNextTimerAsync();
  }
  throw new Error('the work did not end');
}

/** EVM chains: signed transactions become mined ERC-20 transfers. */
class Chains {
  readonly receipts = new Map<string, Record<string, unknown>>();
  readonly userOps = new Map<string, Record<string, unknown>>();
  /** While set, the nodes show only these transactions. */
  held: ReadonlySet<string> | null = null;
  /** Deposit address each transaction paid. */
  readonly paidTo = new Map<string, string>();
  #nonce = 0;

  /** Sign the transfer an EIP-681 URI asks for. */
  async sign(uri: string, delta: number): Promise<{ hex: string; txHash: string }> {
    const [, token, chainId] = /^ethereum:(0x[0-9a-fA-F]{40})@(\d+)\/transfer\?/.exec(uri)!;
    const query = new URLSearchParams(uri.slice(uri.indexOf('?') + 1));
    this.#nonce += 1;
    const raw = await signedTransfer({
      chainId: Number(chainId),
      to: token!,
      deposit: query.get('address')!,
      amount: BigInt(query.get('uint256')!) + BigInt(delta),
      nonce: this.#nonce,
    });
    return { hex: `0x${raw}`, txHash: keccak256(`0x${raw}`) };
  }

  /** Mine a signed transaction. */
  mine(hex: string): string {
    const hash = keccak256(hex as Hex);
    const { to, data } = parseTransaction(hex as Hex);
    const deposit = `0x${data!.slice(34, 74)}`;
    this.paidTo.set(hash, deposit);
    this.receipts.set(
      hash,
      receiptJson(hash, '0x1', [
        transferLog(to!, deposit, BigInt(`0x${data!.slice(74, 138)}`), this.#nonce),
      ]),
    );
    return hash;
  }

  /** Mine a signed transfer as the only user operation of a bundle. */
  mineUserOp(hex: string): { userOpHash: string; bundleTxHash: string } {
    const inner = this.mine(hex);
    const logs = this.receipts.get(inner)!['logs'] as unknown[];
    const bundleTxHash = keccak256(`0x${'b0'.repeat(4)}${inner.slice(2)}`);
    const userOpHash = keccak256(`0x${'0b'.repeat(4)}${inner.slice(2)}`);
    this.receipts.delete(inner);
    this.receipts.set(bundleTxHash, receiptJson(bundleTxHash, '0x1', logs));
    this.userOps.set(
      userOpHash,
      userOpReceiptJson(bundleTxHash, true, logs, { status: '0x1', logs }),
    );
    this.paidTo.set(bundleTxHash, this.paidTo.get(inner)!);
    return { userOpHash, bundleTxHash };
  }

  #shows(hash: string): boolean {
    return this.receipts.has(hash) && this.held?.has(hash) !== false;
  }

  rpc(method: string, [first]: unknown[]): unknown {
    switch (method) {
      case 'eth_gasPrice':
        return '0x3b9aca00';
      case 'eth_getTransactionReceipt':
        return this.#shows(String(first)) ? this.receipts.get(String(first)) : null;
      case 'eth_getUserOperationReceipt':
        return this.userOps.get(String(first)) ?? null;
      case 'eth_getTransactionByHash':
        return this.#shows(String(first)) ? { hash: first } : null;
      case 'eth_sendRawTransaction':
        return this.mine(String(first));
      default:
        throw new Error(`unexpected RPC method ${method}`);
    }
  }
}

/** The LNURL server and the EVM nodes behind `fetch`. */
function outside(chains: Chains) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.host.startsWith('rpc-')) {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: chains.rpc(body.method, body.params),
      });
    }
    if (url.origin !== LNURL_SERVER.baseUrl) {
      throw new Error(`unexpected request to ${url.origin}`);
    }
    if (url.pathname.startsWith('/verify/')) {
      return Response.json({ settled: false });
    }
    if (url.pathname.startsWith('/.well-known/lnurlp/')) {
      return Response.json({
        tag: 'payRequest',
        callback: `${ORIGIN}/lnurlp/${url.pathname.split('/').pop()}/invoice`,
        metadata: METADATA,
        minSendable: 1000,
        maxSendable: 100_000_000_000,
      });
    }
    const { pr } = await mintBolt11(
      Number(url.searchParams.get('amount')),
      createHash('sha256').update(METADATA, 'utf8').digest(),
      3600,
      Math.floor(Date.now() / 1000),
    );
    return Response.json({ pr });
  };
}

/** An Orchestra that quotes every pair and accepts every deposit it is shown. */
class FakeOrchestra {
  stalled = false;
  /** Refund address each deposit address was quoted with. */
  readonly refunds = new Map<string, string>();
  #quotes = 0;
  #orders = 0;

  routes = async (): Promise<unknown> => ({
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
  });

  quote = async (
    request: OrchestraQuoteRequest,
    _key: string,
    deadlineMs: number,
  ): Promise<unknown> => {
    if (this.stalled) {
      // The client's contract: it gives up at the caller's deadline.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, deadlineMs - Date.now());
      });
      return { ok: false, reason: 'unavailable', sent: true };
    }
    this.#quotes += 1;
    const quote = orchestraQuote(request, this.#quotes, Date.now());
    this.refunds.set(quote.depositAddress, request.refundAddress);
    return { ok: true, quote };
  };

  quoteBudgetLeft = (): number => 240;

  submit = async (): Promise<unknown> => {
    this.#orders += 1;
    return { kind: 'order', orderId: `order-${this.#orders}`, status: 'swapping' };
  };

  history = async (): Promise<unknown> => ({ ok: true, orders: [], full: false });

  status = async (): Promise<unknown> => ({ ok: false, reason: 'error' });
}

/**
 * Build the world of one case with a pending till charge at `payUrl`.
 *
 * @param pair - The EVM pair of the run.
 * @param options - `cancelIsFinal`: whether a cancelled payment is final before
 *   the next step; `isFiat`: whether the till charges PHP 12.00 or sats.
 * @returns The world.
 */
export async function openWorld(
  pair: EvmPair,
  { cancelIsFinal, isFiat }: { cancelIsFinal: boolean; isFiat: boolean },
): Promise<CaseWorld> {
  vi.setSystemTime(T0);
  const now = (): number => Date.now();
  const method = SHOP_METHODS.find((row) => row.method === pair.method)!;
  const chains = new Chains();
  const orchestra = new FakeOrchestra();
  const transfers = new Map<string, ShopSparkTransfer>();
  const auth = new InMemoryAuthStore();
  await createWalletAccount(auth, SHOP_ID, 'shop');
  await auth.createAccount({
    ...(await auth.getAccount(SHOP_ID))!,
    id: IDLE_ID,
    username: 'idle',
    sparkPubkey: null,
    sparkPubkeyVerifiedAt: null,
    viewKey: 'e'.repeat(64),
  });
  const idleKey = `02${'a2'.repeat(32)}`;
  await auth.claimSparkPubkey(IDLE_ID, idleKey);
  await auth.markSparkPubkeyVerified(IDLE_ID, idleKey, 'idle', 2);
  const posStore = new InMemoryPosStore();
  const store = new InMemoryShopPaymentStore(posStore);
  const fetchImpl = outside(chains);
  const shop = new ShopPayments({
    store,
    posStore,
    auth,
    lnurlServer: LNURL_SERVER,
    config: {
      orchestraBaseUrl: 'https://orchestra.test',
      orchestraApiKey: 'fn_test',
      evmRpc: new Map(RPC_CHAINS.map((id) => [id, `https://rpc-${id}.test`])),
      refundAddress: REFUND,
    },
    orchestra: orchestra as unknown as OrchestraClient,
    fxSpot: {
      latest: async () => ({
        asOf: new Date(now() - 1_000).toISOString(),
        source: 'test',
        rates: { USD: '100000' },
      }),
    } as unknown as FxSpotStore,
    fetchImpl,
    now,
  });
  const lookup = (id: string): ShopSparkLookup => {
    const transfer = transfers.get(id);
    return transfer === undefined ? { kind: 'not_found' } : { kind: 'found', transfer };
  };
  const spark: ShopSpark = {
    readable: async () => true,
    walletRead: () => undefined,
    watch: () => false,
    unwatch: () => undefined,
    find: async (_walletPubkey, id) => lookup(id),
    findAll: async (_walletPubkey, ids) => new Map(ids.map((id) => [id, lookup(id)])),
  };
  const v2 = new ShopPaymentsV2(shop, spark, claimedSparkDebts);
  // As `createApp` answers a path without a route.
  const app = new Hono()
    .notFound(shopNotFound)
    .route(
      '/.well-known',
      wellKnownRoutes({
        trustedProxies: TRUSTED,
        auth,
        env: {},
        fetchImpl,
        now,
        posStore,
        lnurlServer: LNURL_SERVER,
        shopPayments: shop,
        shopPaymentsV2: v2,
      }),
    )
    .route(
      '/',
      lnurlServerRoutes({
        trustedProxies: TRUSTED,
        auth,
        config: LNURL_SERVER,
        fetchImpl,
        now,
        posStore,
        shopPayments: shop,
        shopPaymentsV2: v2,
      }),
    );
  const account = (await auth.getAccount(SHOP_ID))!;

  /** `POST /pos`: a new charge, its payment, and the payment's v1 offers. */
  async function openCharge(): Promise<void> {
    const createdAt = new Date(now());
    const row = {
      id: crypto.randomUUID(),
      accountId: SHOP_ID,
      amountSats: SATS,
      status: 'pending' as const,
      createdAt,
      expiresAt: new Date(now() + POS_CHARGE_TTL_MS),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: isFiat ? ('PHP' as const) : null,
      amountText: isFiat ? '12.00' : null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    };
    if (!(await shop.createCharge(account, row, now()))) {
      throw new Error('a charge is still pending');
    }
    for (let i = 0; i < 5; i += 1) {
      await turns();
    }
  }

  async function openPayment() {
    return (await store.transaction((tx) => tx.openPayment(SHOP_ID)))!;
  }

  async function isClosed(id: string): Promise<boolean> {
    return (await store.transaction((tx) => tx.getPayment(id)))!.closedAt !== null;
  }

  const request = async (url: string): Promise<{ status: number; text: string }> =>
    drive(
      (async () => {
        const response = await app.request(url);
        return { status: response.status, text: await response.text() };
      })(),
    );

  /** A payment that is seen and not yet decided: a Spark transfer that still settles. */
  async function settling(): Promise<Vars> {
    const spark = { version: '2', method: 'Spark', asset: 'BTC' };
    const details = await request(
      `${ORIGIN}/.well-known/lnurlp/shop?${new URLSearchParams(spark)}`,
    );
    const { quote } = JSON.parse(details.text) as { quote: string };
    const tx = sendSpark(SATS, 'settling');
    await request(`${ORIGIN}/lnurlp/tx/shop?${new URLSearchParams({ ...spark, quote, tx })}`);
    return {};
  }

  let ticks = 0;
  /** Time passes with the watcher running, as in the api. */
  async function sleep(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= WATCHER_MS) {
      await vi.advanceTimersByTimeAsync(Math.min(left, WATCHER_MS));
      ticks += 1;
      await drive(runShopPaymentTick(shop, ticks, v2));
    }
  }

  function sendSpark(amountSats: number, state: ShopSparkTransfer['state']): string {
    const id = `0198c2f4-7a1b-7c3d-9e2f-${String(transfers.size + 1).padStart(12, '0')}`;
    transfers.set(id, {
      id,
      incoming: true,
      sparkInvoice: null,
      amountSats,
      createdAt: new Date(now()),
      state,
      expiresAt: null,
    });
    return id;
  }

  /** The LNURL server's signed notice of a settled invoice. */
  async function settled(paymentHash: string): Promise<void> {
    if (!(await shop.settleNotice(paymentHash))) {
      throw new Error('no payment has this invoice');
    }
  }

  const hooks: Record<string, (args: Record<string, unknown>) => Promise<Vars>> = {
    'third-party-stall': async () => {
      orchestra.stalled = true;
      return {};
    },
    'cancel-payment': async () => {
      const { id } = await openPayment();
      await shop.cancelCharge(SHOP_ID, now());
      // The status stays `Pending` until the watcher's final settlement read.
      while (cancelIsFinal && !(await isClosed(id))) {
        await sleep(60_000);
      }
      return {};
    },
    // The payment ends with its window: let the time before it pass.
    'end-payment-in': async ({ ms }) => {
      await sleep((await openPayment()).windowEndsAt.getTime() - now() - Number(ms));
      return {};
    },
    'internal-fault': async () => {
      vi.spyOn(store, 'transaction').mockRejectedValueOnce(new Error('connection lost'));
      return {};
    },
    // The api has no maintenance state. It serves no details while another
    // payment is being confirmed.
    maintenance: settling,
    'payment-settling': settling,
    // The nodes know nothing of what is mined from now on.
    'hold-visibility': async () => {
      chains.held = new Set(chains.receipts.keys());
      return {};
    },
    'release-visibility': async () => {
      chains.held = null;
      return {};
    },
    // The accepted order pays the invoice, then the till asks for the next amount.
    'create-payment': async () => {
      const charge = (await posStore.currentPending(SHOP_ID, now()))!;
      const payment = (await store.transaction((tx) => tx.paymentForCharge(charge.id)))!;
      await settled(payment.paymentHash);
      await openCharge();
      return {};
    },
    'spark-transfer': async ({ amountDelta, capture }) => ({
      [String(capture)]: sendSpark(SATS + Number(amountDelta), 'final'),
    }),
  };

  const act = async (action: string, args: Record<string, unknown>): Promise<Vars> => {
    const text = (name: string): string => String(args[name]);
    switch (action) {
      case 'fixture': {
        const hook = hooks[text('hook')];
        if (hook === undefined) {
          throw new Error(`no hook ${text('hook')}`);
        }
        return hook(args);
      }
      case 'payInvoice':
        await settled(decodeBolt11(text('pr'))!.paymentHash);
        return {};
      case 'signTransaction':
        return chains.sign(text('uri'), Number(args['amountDelta'] ?? 0));
      case 'broadcast':
        return { txHash: chains.mine(text('hex')) };
      case 'payUri': {
        const { hex } = await chains.sign(text('uri'), 0);
        if (args['via'] === 'erc4337-bundler') {
          const mined = chains.mineUserOp(hex);
          return { proofValue: mined.bundleTxHash, ...mined };
        }
        return { proofValue: chains.mine(hex) };
      }
      case 'assertNotBroadcast':
        await sleep(Number(args['ms']));
        if (chains.receipts.has(text('txHash'))) {
          throw new Error('the transaction was broadcast');
        }
        return {};
      // Orchestra holds the second deposit: it goes back to the address its
      // quote named, and no proof of the api books it.
      case 'assertRefund': {
        const deposit = chains.paidTo.get(text('proofValue'))!;
        const proofs = await store.transaction(async (tx) => {
          const charge = (await tx.pendingCharge(SHOP_ID, now()))!;
          return tx.proofsOf((await tx.paymentForCharge(charge.id))!.id);
        });
        const booked = proofs.filter((proof) => proof.result === 'accepted');
        if (
          orchestra.refunds.get(deposit) !== REFUND ||
          booked.length !== 1 ||
          booked[0]!.txHash === args['proofValue']
        ) {
          throw new Error('the second deposit is not refunded');
        }
        return {};
      }
      default:
        throw new Error(`unknown action ${action}`);
    }
  };

  await openCharge();
  const base = `${ORIGIN}/.well-known/lnurlp`;
  return {
    vars: {
      payUrl: `${base}/shop`,
      payUrlBtc: `${base}/shop`,
      payUrlIdle: `${base}/idle`,
      payUrlUnknown: `${base}/nobody`,
      payUrlNoLink: `${ORIGIN}/no-link`,
      statusUrlUnknown: `${ORIGIN}/lnurlp/status/${crypto.randomUUID()}`,
      proofUrlUnknown: `${ORIGIN}/lnurlp/tx/nobody`,
      evmMethod: method.method,
      evmToken: pair.asset,
      evmTokenDecimals: method.decimals,
      evmChainId: method.chainId,
      evmTokenContract: method.contracts[pair.asset],
      v1Method: method.method,
      v1Asset: pair.asset,
      unavailableMethod: 'Base',
      unavailableAsset: 'USDC',
      unofferedMethod: 'Bitcoin',
      unofferedAsset: 'BTC',
    },
    now,
    sleep,
    request,
    act,
  };
}
