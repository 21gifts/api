import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { POS_CHARGE_TTL_MS, type PosCharge } from '@/lib/pos-charge';
import {
  SHOP_ASSETS,
  SHOP_FINAL_SETTLE_DELAY_MS,
  SHOP_METHODS,
  recordProofOrder,
} from '@/lib/shop-payment';
import type {
  ShopDetails,
  ShopEndReason,
  ShopPayment,
  ShopSecondReceipt,
  ShopSparkProof,
} from '@/lib/shop-payment-store';
import { SHOP_V2_COMPARE_WAIT_MS, ShopPaymentsV2 } from '@/lib/shop-payment-v2';
import { parseProofForm } from '@/lib/shop-proof';
import {
  SHOP_V2_DEBT_RETRY_MS,
  SHOP_V2_MAX_SPARK_REPORTS,
  SHOP_V2_PROOF_WINDOW_MS,
  SHOP_V2_SPARK_REREAD_MS,
  SHOP_V2_SPARK_REST_MS,
  confirmSparkTransfers,
  handleShopProofV2,
  rereadShopSparkProofs,
  shopSparkTransferSeen,
} from '@/lib/shop-proof-v2';
import { viewerShopSpark } from '@/lib/shop-spark';
import { encodeSparkInvoice, uuidV7 } from '@/lib/spark-invoice';
import type { SparkClaimResult, SparkDebt } from '@/lib/spark-transfer-claim';
import type { SparkViewer } from '@/lib/spark-viewer';
import {
  ACCOUNT_ID,
  OFFER_USDT,
  OTHER_ACCOUNT_ID,
  OTHER_PAYMENT_ID,
  PAYMENT_HASH,
  PAYMENT_ID,
  QUOTE_ID,
  T0,
  getProof,
  insertProofs,
  loggedEvents,
  offerRow,
  proofRow,
  proofsOf,
  quoteRow,
  signedTransfer,
  txHash,
  uid,
  userOpReceiptJson,
} from '@/__tests__/helpers/shop-proof-fixture';
import {
  CLIENT,
  OTHER_CLIENT,
  OTHER_SCAN_QUOTE,
  SCAN_QUOTE,
  SHOP,
  TRANSFER,
  TRANSFER_2,
  callback,
  hookTx,
  open,
  prove,
  query,
  read,
  scan,
  sendEvm,
  sendSpark,
  stored,
  v2Harness,
  type V2Harness,
} from '@/__tests__/helpers/shop-v2-fixture';
import { WALLET_PUBKEY } from '@/__tests__/helpers/wallet-lnurl';

const HASH = txHash('a1');
const HASH_2 = txHash('b2');
const PENDING = { status: 503, body: { code: 'PROOF_PENDING', retryAfter: 5 } };
const REJECTED = { status: 400, body: { code: 'PROOF_REJECTED' } };
const EXPIRED = { status: 404, body: { code: 'QUOTE_EXPIRED' } };
const LIMITED = { status: 503, body: { code: 'RATE_LIMITED', retryAfter: 60 } };

let warn: MockInstance;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Timers the test moves; the harness has its own clock. */
function fakeTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

/** The answer of a request that may wait for the rest after the last shared read. */
async function afterRest<T>(request: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(SHOP_V2_SPARK_REST_MS);
  return request;
}

/** Names of the logged events. */
function events(): unknown[] {
  return loggedEvents(warn).map((row) => row['event']);
}

/** The 200 answer of an accepted proof. */
function accepted(txId: string): unknown {
  return { status: 200, body: { version: 2, txId } };
}

/** Details of a method, issued through the callback. */
async function details(h: V2Harness, method = 'Polygon', asset = 'USDT'): Promise<string> {
  const answer = await callback(h, method, asset);
  expect(answer.status).toBe(200);
  // Only the calls of the proof are counted, not the gas price of the details.
  h.rpcCalls.length = 0;
  return String(answer.body['quote']);
}

/** An open payment with details of a method, ten seconds later. */
async function ready(method = 'Polygon', asset = 'USDT'): Promise<{ h: V2Harness; quote: string }> {
  const h = v2Harness();
  await open(h);
  const quote = await details(h, method, asset);
  h.clock.now = T0 + 10_000;
  return { h, quote };
}

/** An EVM proof request on Polygon USDT details. */
function evm(quote: string, values: Record<string, string>): Record<string, string> {
  return { quote, method: 'Polygon', asset: 'USDT', ...values };
}

/** A Spark proof request. */
function spark(quote: string, tx: string = TRANSFER): Record<string, string> {
  return { quote, method: 'Spark', asset: 'BTC', tx };
}

/** A transfer ID nobody ever sent. */
function invented(n: number): string {
  return `01900000-0000-7000-8000-00000001${String(n).padStart(4, '0')}`;
}

/** Orchestra answers the next submit with an order. */
function orderOnSubmit(h: V2Harness, status: string): void {
  h.orchestra.submit.mockResolvedValueOnce({ kind: 'order', orderId: 'order-1', status });
}

/** Orchestra reports a later status of the order of a proof. */
async function orderStatus(h: V2Harness, proofId: string, status: string): Promise<void> {
  await h.store.transaction((tx) =>
    recordProofOrder(tx, proofId, { orderId: 'order-1', status }, h.clock.now),
  );
}

/** The signed transfer of an EVM quote and its hash. */
async function signed(h: V2Harness, quote: string): Promise<{ hex: string; hash: string }> {
  const [offer] = await h.store.transaction((tx) => tx.offersOf(quote));
  const hex = await signedTransfer({
    to: offer!.tokenAddress,
    deposit: offer!.depositAddress,
    amount: BigInt(offer!.amountIn),
  });
  return { hex, hash: parseProofForm({ tx: null, hex })!.hash };
}

/** Methods the fake RPC node was asked. */
function rpcMethods(h: V2Harness): string[] {
  return h.rpcCalls.map((call) => call.method);
}

/** Spark proofs of the payment. */
function sparkProofs(h: V2Harness): Promise<ShopSparkProof[]> {
  return h.store.transaction((tx) => tx.sparkProofsOf(PAYMENT_ID));
}

/** Second receipts of the payment. */
function receipts(h: V2Harness): Promise<ShopSecondReceipt[]> {
  return h.store.transaction((tx) => tx.secondReceiptsOf(PAYMENT_ID));
}

/** Insert closed Spark details beside the current ones. */
async function moreDetails(h: V2Harness, over: Partial<ShopDetails> = {}): Promise<string> {
  const row: ShopDetails = {
    id: uid(0x701),
    paymentId: PAYMENT_ID,
    scanId: uid(0x5a3),
    method: 'Spark',
    asset: 'BTC',
    expiresAt: new Date(T0 + 300_000),
    createdAt: new Date(T0),
    closedAt: new Date(T0 + 1),
    clientRef: null,
    ...over,
  };
  await h.store.transaction((tx) => tx.insertDetails(row));
  return row.id;
}

/** A till charge of the shop. */
async function charge(h: V2Harness, over: Partial<PosCharge> = {}): Promise<PosCharge> {
  const row: PosCharge = {
    id: uid(0x801),
    accountId: ACCOUNT_ID,
    amountSats: 2100,
    status: 'pending',
    createdAt: new Date(T0),
    expiresAt: new Date(T0 + POS_CHARGE_TTL_MS),
    paidAt: null,
    sparkInvoice: null,
    amountCurrency: null,
    amountText: null,
    fiatUsd: null,
    fiatChf: null,
    fiatEur: null,
    fiatPhp: null,
    ...over,
  };
  await h.shop.deps.posStore.create(row);
  return row;
}

/** The till charge as stored. */
function storedCharge(h: V2Harness): Promise<PosCharge | null> {
  return h.store.transaction((tx) => tx.getCharge(uid(0x801)));
}

/** Change the seeded payment. */
async function patch(h: V2Harness, values: Partial<ShopPayment>): Promise<void> {
  await h.store.transaction((tx) => tx.updatePayment(PAYMENT_ID, {}, values));
}

describe('version and quote', () => {
  it('leaves a v1 quote to v1, whatever else the request names', async () => {
    const h = v2Harness();
    await open(h);
    await h.store.transaction(async (tx) => {
      await tx.insertQuote(quoteRow());
      await tx.insertOffers([offerRow()]);
    });
    expect(await prove(h, evm(QUOTE_ID, { tx: HASH }))).toBeNull();
    expect(await prove(h, { quote: QUOTE_ID, tx: [HASH, HASH] })).toBeNull();
  });

  it('asks for exactly one quote before anything else', async () => {
    const { h, quote } = await ready();
    for (const quotes of [[], [''], [quote, quote]]) {
      const values = { method: 'Nope', quote: quotes };
      expect(await prove(h, values)).toMatchObject({
        status: 400,
        body: { version: 2, code: 'INVALID_REQUEST', field: 'quote' },
      });
      expect(await prove(h, values, true)).toMatchObject(LIMITED);
    }
  });

  it('answers QUOTE_EXPIRED for a malformed, unknown, scan, or foreign quote', async () => {
    const h = v2Harness();
    await open(h);
    await open(h, {
      id: OTHER_PAYMENT_ID,
      accountId: OTHER_ACCOUNT_ID,
      paymentHash: 'cd'.repeat(32),
      v2QuoteKey: uid(0x502),
    });
    const foreign = await moreDetails(h, { paymentId: OTHER_PAYMENT_ID });
    for (const quote of ['x', uid(0x999), SCAN_QUOTE, foreign]) {
      expect(await prove(h, spark(quote))).toMatchObject(EXPIRED);
      expect(await prove(h, spark(quote), true)).toMatchObject(LIMITED);
    }
    expect(h.find).not.toHaveBeenCalled();
  });

  it('names the parameter at fault', async () => {
    const { h, quote } = await ready();
    const good = evm(quote, { tx: HASH });
    const cases: [Record<string, string | string[]>, string][] = [
      [{ ...good, tx: [HASH, HASH] }, 'tx'],
      [{ ...good, tx: [] }, 'tx'],
      [{ quote, tx: HASH }, 'method'],
      [{ ...good, method: 'Ethereum' }, 'method'],
      [{ ...good, method: ['Polygon', 'Polygon'], tx: [HASH, HASH] }, 'method'],
      [{ quote, method: 'Polygon', tx: HASH }, 'asset'],
      [{ ...good, asset: 'USDC' }, 'asset'],
      [{ quote, method: 'Polygon', asset: 'USDT' }, 'proof'],
      [{ ...good, hex: 'ab' }, 'proof'],
      [evm(quote, { sender: 'x' }), 'sender'],
      [evm(quote, { tx: '0x12' }), 'tx'],
      [evm(quote, { hex: '0x12' }), 'hex'],
      [evm(quote, { userOp: 'zz' }), 'userOp'],
    ];
    for (const [values, field] of cases) {
      expect(await prove(h, values)).toMatchObject({
        status: 400,
        body: { version: 2, code: 'INVALID_REQUEST', field },
      });
      expect(await prove(h, values, true)).toMatchObject(LIMITED);
    }
    // Past the proof window the quote comes first.
    h.clock.now = T0 + 90_000 + SHOP_V2_PROOF_WINDOW_MS;
    expect(await prove(h, { ...good, asset: 'USDC' })).toMatchObject(EXPIRED);
    expect(h.rpcCalls).toEqual([]);
  });

  it('takes only a transfer ID for Spark and no proof for Lightning', async () => {
    const h = v2Harness();
    await open(h);
    const sparkQuote = await details(h, 'Spark', 'BTC');
    const base = { quote: sparkQuote, method: 'Spark', asset: 'BTC' };
    const lightning = await details(h, 'Lightning', 'BTC');
    for (const [values, field] of [
      [{ ...base, tx: HASH }, 'tx'],
      [{ ...base, hex: 'ab' }, 'hex'],
      [{ quote: lightning, method: 'Lightning', asset: 'BTC', tx: HASH }, 'tx'],
    ] as const) {
      expect(await prove(h, values)).toMatchObject({ body: { code: 'INVALID_REQUEST', field } });
    }
  });
});

describe('EVM proof', () => {
  it.each(
    SHOP_METHODS.flatMap((row) => SHOP_ASSETS.map((asset) => [row.method, asset, row] as const)),
  )('accepts a transfer of %s %s', async (method, asset, row) => {
    const h = v2Harness();
    (h.shop.deps.config!.evmRpc as Map<number, string>).set(
      row.chainId,
      `https://rpc.${row.chainId}.test`,
    );
    await open(h);
    const quote = await details(h, method, asset);
    await sendEvm(h, quote, HASH);
    orderOnSubmit(h, 'swapping');
    // Names match without regard to case, the hash also without 0x.
    expect(
      await prove(h, {
        quote: quote.toUpperCase(),
        method: method.toLowerCase(),
        asset: asset.toLowerCase(),
        tx: HASH.slice(2).toUpperCase(),
      }),
    ).toEqual(accepted(HASH));
    expect(await stored(h)).toMatchObject({ status: 'accepted' });
  });

  it('accepts a user operation and answers its repeats from the record', async () => {
    const { h, quote } = await ready();
    await sendEvm(h, quote, HASH);
    const receipt = h.rpc['eth_getTransactionReceipt']!([HASH], '') as {
      result: { logs: unknown[] };
    };
    h.rpc['eth_getTransactionReceipt'] = () => ({ result: null });
    h.rpc['eth_getUserOperationReceipt'] = () => ({
      result: userOpReceiptJson(HASH, true, receipt.result.logs),
    });
    orderOnSubmit(h, 'swapping');
    const values = evm(quote, { userOp: HASH_2 });
    expect(await prove(h, values)).toEqual(accepted(HASH));
    const calls = h.rpcCalls.length;
    // Over the limit too, but not once the proof window ended.
    expect(await prove(h, values, true)).toEqual(accepted(HASH));
    const { expiresAt } = (await h.store.transaction((tx) => tx.getDetails(quote)))!;
    h.clock.now = expiresAt.getTime() + SHOP_V2_PROOF_WINDOW_MS - 1;
    expect(await prove(h, values)).toEqual(accepted(HASH));
    h.clock.now += 1;
    expect(await prove(h, values)).toMatchObject(EXPIRED);
    expect(await prove(h, values, true)).toMatchObject(LIMITED);
    expect(h.rpcCalls).toHaveLength(calls);
  });

  it('keeps a hash nobody knows pending and stores it once', async () => {
    const { h, quote } = await ready();
    const values = evm(quote, { tx: HASH });
    expect(await prove(h, values)).toMatchObject(PENDING);
    expect(await prove(h, values)).toMatchObject(PENDING);
    expect(await h.store.transaction((tx) => tx.countLookups(quote))).toBe(1);
    // An unverified hash does not hold back other details.
    expect((await callback(h, 'Ethereum', 'USDT')).status).toBe(200);
    // A hash without a stored proof is not answered over the limit.
    expect(await prove(h, values, true)).toMatchObject(LIMITED);
    await sendEvm(h, quote, HASH);
    orderOnSubmit(h, 'swapping');
    expect(await prove(h, values)).toEqual(accepted(HASH));
  });

  it('records a reverted transaction as rejected and then issues new details', async () => {
    const { h, quote } = await ready();
    h.rpc['eth_getTransactionReceipt'] = () => ({
      result: { transactionHash: HASH, status: '0x0', logs: [] },
    });
    const values = evm(quote, { tx: HASH });
    expect(await prove(h, values)).toMatchObject(REJECTED);
    const calls = h.rpcCalls.length;
    expect(await prove(h, values)).toMatchObject(REJECTED);
    expect(await prove(h, values, true)).toMatchObject(REJECTED);
    expect(h.rpcCalls).toHaveLength(calls);
    expect(await details(h)).not.toBe(quote);
  });

  it('closes the lookup of a hash that is found rejected later', async () => {
    const { h, quote } = await ready();
    const values = evm(quote, { tx: HASH });
    expect(await prove(h, values)).toMatchObject(PENDING);
    h.rpc['eth_getTransactionReceipt'] = () => ({
      result: { transactionHash: HASH, status: '0x1', logs: [] },
    });
    expect(await prove(h, values)).toMatchObject(REJECTED);
    const lookup = await h.store.transaction((tx) => tx.findLookup(137, HASH, quote));
    expect(lookup?.doneAt).toEqual(new Date(h.clock.now));
    expect(await prove(h, values)).toMatchObject(REJECTED);
  });

  it('decides nothing from a lookup that only expired', async () => {
    const { h, quote } = await ready();
    const values = evm(quote, { tx: HASH });
    await prove(h, values);
    h.clock.now += 3_600_000;
    await h.store.transaction(async (tx) => {
      const lookup = await tx.findLookup(137, HASH, quote);
      await tx.updateLookup(lookup!.id, { doneAt: new Date(h.clock.now) });
    });
    expect(await prove(h, values)).toMatchObject(EXPIRED);
  });

  it('rejects a transfer another quote already used', async () => {
    const { h, quote } = await ready();
    await h.store.transaction(async (tx) => {
      await tx.insertQuote(quoteRow());
      await tx.insertOffers([offerRow()]);
    });
    await insertProofs(h, proofRow({ offerId: OFFER_USDT, result: 'refused' }));
    await sendEvm(h, quote, HASH);
    expect(await prove(h, evm(quote, { tx: HASH }))).toMatchObject(REJECTED);
  });

  it('keeps an unresolved or held order pending and holds back other details', async () => {
    const { h, quote } = await ready();
    await sendEvm(h, quote, HASH);
    const values = evm(quote, { tx: HASH });
    expect(await prove(h, values)).toMatchObject(PENDING);
    expect(await callback(h, 'Spark', 'BTC')).toMatchObject({
      status: 503,
      body: { code: 'TEMPORARILY_UNAVAILABLE', retryAfter: 5 },
    });
    orderOnSubmit(h, 'unfulfilled');
    h.clock.now += 5_000;
    expect(await prove(h, values)).toMatchObject(PENDING);
    const [proof] = await proofsOf(h);
    expect(proof).toMatchObject({ providerOrder: 'order-1', result: null });
    // A stuck proof waits for an operator; it is no refusal.
    await h.store.transaction((tx) => tx.updateProof(proof!.id, {}, { result: 'stuck' }));
    expect(await prove(h, values)).toMatchObject(PENDING);
  });

  it('does not let a dust deposit hold back other details', async () => {
    const { h, quote } = await ready();
    await sendEvm(h, quote, HASH, 1n);
    expect(await prove(h, evm(quote, { tx: HASH }))).toMatchObject(PENDING);
    expect((await callback(h, 'Ethereum', 'USDT')).status).toBe(200);
  });

  it('rejects a wrong amount once Orchestra refuses it', async () => {
    const { h, quote } = await ready();
    await sendEvm(h, quote, HASH, 1n);
    h.orchestra.submit.mockResolvedValueOnce({ kind: 'mismatch' });
    expect(await prove(h, evm(quote, { tx: HASH }))).toMatchObject(REJECTED);
    expect(await details(h)).not.toBe(quote);
  });

  it.each(['refunded', 'failed', 'fallback_delivered', 'expired'])(
    'rejects a proof whose order ends as %s, also after it was accepted',
    async (status) => {
      const { h, quote } = await ready();
      await sendEvm(h, quote, HASH);
      orderOnSubmit(h, 'swapping');
      const values = evm(quote, { tx: HASH });
      expect(await prove(h, values)).toEqual(accepted(HASH));
      const [proof] = await proofsOf(h);
      await orderStatus(h, proof!.id, status);
      expect(await prove(h, values)).toMatchObject(REJECTED);
      expect(await stored(h)).toMatchObject({ status: 'ended' });
    },
  );

  it('rejects a deposit Orchestra saw too late', async () => {
    const { h, quote } = await ready();
    h.clock.now = T0 + 300_000;
    await sendEvm(h, quote, HASH);
    h.orchestra.submit.mockResolvedValueOnce({ kind: 'quote_expired' });
    expect(await prove(h, evm(quote, { tx: HASH }))).toMatchObject(REJECTED);
    expect(events()).toContain('shop.alert.late_deposit');
  });

  it('rejects the second of two transfers for one payment', async () => {
    const h = v2Harness();
    await open(h);
    const first = await details(h);
    const second = await details(h, 'Ethereum');
    await sendEvm(h, first, HASH);
    orderOnSubmit(h, 'swapping');
    expect(await prove(h, evm(first, { tx: HASH }))).toEqual(accepted(HASH));
    await sendEvm(h, second, HASH_2);
    h.orchestra.submit.mockResolvedValueOnce({
      kind: 'order',
      orderId: 'order-2',
      status: 'swapping',
    });
    expect(await prove(h, { ...evm(second, { tx: HASH_2 }), method: 'Ethereum' })).toMatchObject(
      REJECTED,
    );
    expect(events()).toContain('shop.proof.superseded');
  });

  it('accepts a hash until 15 minutes after expiryDate', async () => {
    const h = v2Harness();
    await open(h);
    const answer = await callback(h, 'Polygon', 'USDT');
    const quote = String(answer.body['quote']);
    const endMs = Date.parse(String(answer.body['expiryDate'])) + SHOP_V2_PROOF_WINDOW_MS;
    h.clock.now = endMs - 1;
    expect(await prove(h, evm(quote, { tx: HASH }))).toMatchObject(PENDING);
    h.clock.now = endMs;
    expect(await prove(h, evm(quote, { tx: HASH }))).toMatchObject(EXPIRED);
  });

  it('keeps a proof pending while the chain has no endpoint', async () => {
    const { h, quote } = await ready();
    (h.shop.deps.config!.evmRpc as Map<number, string>).delete(137);
    expect(await prove(h, evm(quote, { tx: HASH }))).toMatchObject(PENDING);
    expect(await h.store.transaction((tx) => tx.countLookups(quote))).toBe(1);
    // Stored once, and at most four hashes per quote.
    await prove(h, evm(quote, { tx: HASH }));
    for (const byte of ['b1', 'b2', 'b3', 'b4']) {
      expect(await prove(h, evm(quote, { tx: txHash(byte) }))).toMatchObject(PENDING);
    }
    expect(await h.store.transaction((tx) => tx.countLookups(quote))).toBe(4);
    // A stored proof is answered as it stands.
    const [offer] = await h.store.transaction((tx) => tx.offersOf(quote));
    await insertProofs(h, proofRow({ offerId: offer!.id, txHash: txHash('c1') }));
    expect(await prove(h, evm(quote, { tx: txHash('c1') }))).toMatchObject(PENDING);
    expect(h.rpcCalls).toEqual([]);
  });
});

describe('signed transaction', () => {
  it('broadcasts it once and accepts it when it is mined', async () => {
    const { h, quote } = await ready();
    const { hex, hash } = await signed(h, quote);
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(PENDING);
    await sendEvm(h, quote, hash);
    orderOnSubmit(h, 'swapping');
    h.clock.now += 5_000;
    expect(await prove(h, evm(quote, { hex: `0x${hex}` }))).toEqual(accepted(hash));
    expect(rpcMethods(h).filter((name) => name === 'eth_sendRawTransaction')).toHaveLength(1);
  });

  it('never broadcasts one first received at or after expiryDate', async () => {
    const h = v2Harness();
    await open(h);
    const answer = await callback(h, 'Polygon', 'USDT');
    const quote = String(answer.body['quote']);
    const { hex } = await signed(h, quote);
    h.rpcCalls.length = 0;
    h.clock.now = Date.parse(String(answer.body['expiryDate']));
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(EXPIRED);
    expect(h.rpcCalls).toEqual([]);
  });

  it('takes the hash alone for no receipt of the signed bytes', async () => {
    const h = v2Harness();
    await open(h);
    const answer = await callback(h, 'Polygon', 'USDT');
    const quote = String(answer.body['quote']);
    const { hex, hash } = await signed(h, quote);
    expect(await prove(h, evm(quote, { tx: hash }))).toMatchObject(PENDING);
    h.rpcCalls.length = 0;
    h.clock.now = Date.parse(String(answer.body['expiryDate']));
    for (let n = 0; n < 2; n += 1) {
      expect(await prove(h, evm(quote, { hex }))).toMatchObject(EXPIRED);
    }
    expect(h.rpcCalls).toEqual([]);
    expect(await proofsOf(h)).toEqual([]);
  });

  it('remembers signed bytes received in time after the hash alone', async () => {
    const h = v2Harness();
    await open(h);
    const answer = await callback(h, 'Polygon', 'USDT');
    const quote = String(answer.body['quote']);
    const { hex, hash } = await signed(h, quote);
    expect(await prove(h, evm(quote, { tx: hash }))).toMatchObject(PENDING);
    const gasPrice = h.rpc['eth_gasPrice']!;
    h.rpc['eth_gasPrice'] = () => 'transport';
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(PENDING);
    h.rpc['eth_gasPrice'] = gasPrice;
    h.clock.now = Date.parse(String(answer.body['expiryDate'])) + 1_000;
    await sendEvm(h, quote, hash);
    orderOnSubmit(h, 'swapping');
    expect(await prove(h, evm(quote, { hex }))).toEqual(accepted(hash));
  });

  it('broadcasts a repeat after expiryDate when the first was received in time', async () => {
    const h = v2Harness();
    await open(h);
    const answer = await callback(h, 'Polygon', 'USDT');
    const quote = String(answer.body['quote']);
    const { hex, hash } = await signed(h, quote);
    const gasPrice = h.rpc['eth_gasPrice']!;
    h.rpc['eth_gasPrice'] = () => 'transport';
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(PENDING);
    expect(rpcMethods(h)).not.toContain('eth_sendRawTransaction');
    h.rpc['eth_gasPrice'] = gasPrice;
    h.clock.now = Date.parse(String(answer.body['expiryDate'])) + 1_000;
    await sendEvm(h, quote, hash);
    orderOnSubmit(h, 'swapping');
    expect(await prove(h, evm(quote, { hex }))).toEqual(accepted(hash));
  });

  it('rejects one that does not pay the details, without a broadcast', async () => {
    const { h, quote } = await ready();
    const hex = await signedTransfer({ amount: 1n });
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(REJECTED);
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(REJECTED);
    expect(rpcMethods(h)).not.toContain('eth_sendRawTransaction');
  });

  it('answers a refusal at once only when the node took nothing', async () => {
    const { h, quote } = await ready();
    const { hex } = await signed(h, quote);
    h.rpc['eth_sendRawTransaction'] = () => ({ error: 'insufficient funds for gas' });
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(REJECTED);
  });

  it('answers the first request with 503 when the broadcast transaction reverted', async () => {
    const { h, quote } = await ready();
    const { hex, hash } = await signed(h, quote);
    h.rpc['eth_getTransactionReceipt'] = () => ({
      result: { transactionHash: hash, status: '0x0', logs: [] },
    });
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(PENDING);
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(REJECTED);
  });

  it.each(['paid', 'ended', 'accepted'] as const)(
    'does not broadcast for a payment that is %s',
    async (status) => {
      const { h, quote } = await ready();
      const { hex } = await signed(h, quote);
      await patch(h, { status });
      expect(await prove(h, evm(quote, { hex }))).toMatchObject(REJECTED);
      expect(h.rpcCalls).toEqual([]);
    },
  );

  it('answers one received after expiryDate by whether another payment completed it', async () => {
    for (const [status, answer] of [
      ['paid', REJECTED],
      ['accepted', REJECTED],
      ['ended', EXPIRED],
    ] as const) {
      const { h, quote } = await ready();
      const { hex } = await signed(h, quote);
      await patch(h, { status });
      h.clock.now = T0 + 90_000;
      expect(await prove(h, evm(quote, { hex }))).toMatchObject(answer);
      expect(h.rpcCalls).toEqual([]);
    }
  });

  it('does not broadcast while a Spark transfer settles', async () => {
    fakeTimers();
    const h = v2Harness();
    await open(h);
    const quote = await details(h);
    const sparkQuote = await details(h, 'Spark', 'BTC');
    h.clock.now = T0 + 15_000;
    sendSpark(h, { state: 'settling' });
    expect(await prove(h, spark(sparkQuote))).toMatchObject(PENDING);
    const { hex } = await signed(h, quote);
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(REJECTED);
    expect(h.rpcCalls).toEqual([]);
    // Also at or after expiryDate, where it would otherwise be QUOTE_EXPIRED.
    const late = await signedTransfer({ nonce: 9 });
    h.clock.now = T0 + 90_000;
    expect(await afterRest(prove(h, evm(quote, { hex: late })))).toMatchObject(REJECTED);
    expect(h.rpcCalls).toEqual([]);
  });

  it('holds back other details and other transactions once it was broadcast', async () => {
    const { h, quote } = await ready();
    const other = String(
      (await callback(h, 'Polygon', 'USDT', { quote: OTHER_SCAN_QUOTE })).body['quote'],
    );
    const { hex } = await signed(h, quote);
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(PENDING);
    expect((await callback(h, 'Lightning', 'BTC')).body).toMatchObject({
      code: 'TEMPORARILY_UNAVAILABLE',
    });
    const second = await signed(h, other);
    expect(await prove(h, evm(other, { hex: second.hex }))).toMatchObject(REJECTED);
    expect(rpcMethods(h).filter((name) => name === 'eth_sendRawTransaction')).toHaveLength(1);
  });

  it('broadcasts one of two transactions that arrive at the same time', async () => {
    const { h, quote } = await ready();
    const other = String(
      (await callback(h, 'Polygon', 'USDT', { quote: OTHER_SCAN_QUOTE })).body['quote'],
    );
    const [one, two] = [await signed(h, quote), await signed(h, other)];
    const answers = await Promise.all([
      prove(h, evm(quote, { hex: one.hex })),
      prove(h, evm(other, { hex: two.hex })),
    ]);
    expect(answers.map((answer) => answer!.status).sort()).toEqual([400, 503]);
    expect(rpcMethods(h).filter((name) => name === 'eth_sendRawTransaction')).toHaveLength(1);
  });

  it('does not broadcast when a Spark transfer paid while it was verified', async () => {
    const { h, quote } = await ready();
    const { hex } = await signed(h, quote);
    h.rpc['eth_gasPrice'] = () => {
      void patch(h, { status: 'paid', paidAt: new Date(h.clock.now), paidBy: 'spark' });
      return { result: '0x3b9aca00' };
    };
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(REJECTED);
    expect(rpcMethods(h)).not.toContain('eth_sendRawTransaction');
  });

  it('lets a store failure through while the transaction is stored', async () => {
    const { h, quote } = await ready();
    const { hex } = await signed(h, quote);
    hookTx(h, 'insertProof', () => Promise.reject(new Error('connection lost')));
    await expect(prove(h, evm(quote, { hex }))).rejects.toThrow('connection lost');
    expect(rpcMethods(h)).not.toContain('eth_sendRawTransaction');
  });
});

describe('Spark proof', () => {
  it('pays the payment and its till charge once', async () => {
    const h = v2Harness();
    const row = await charge(h);
    await open(h, { posChargeId: row.id });
    const quote = await details(h, 'Spark', 'BTC');
    h.clock.now = T0 + 15_000;
    sendSpark(h);
    expect(await prove(h, spark(quote, TRANSFER.toUpperCase()))).toEqual(accepted(TRANSFER));
    expect(h.find).toHaveBeenCalledWith(
      WALLET_PUBKEY,
      TRANSFER,
      new Date(T0 - 3_600_000),
      h.clock.now + 13_000,
    );
    // The BOLT11 stays payable, so its settlement reads go on.
    expect(await stored(h)).toMatchObject({
      status: 'paid',
      paidBy: 'spark',
      paidAt: new Date(h.clock.now),
      nextSettleAt: new Date(T0 + 5_000),
    });
    expect(await storedCharge(h)).toMatchObject({ status: 'paid' });
    // Repeats come from the record, also over the limit, until the window ends.
    h.clock.now = T0 + 600_000;
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    expect(await prove(h, spark(quote), true)).toEqual(accepted(TRANSFER));
    h.clock.now = T0 + 86_400_000;
    expect(await prove(h, spark(quote))).toMatchObject({ body: { code: 'QUOTE_EXPIRED' } });
    expect(h.find).toHaveBeenCalledTimes(1);
    expect(events().filter((event) => event === 'shop.payment.paid')).toHaveLength(1);
    expect(await receipts(h)).toEqual([]);
  });

  it('keeps an unseen transfer pending until it is seen', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'reported', transferId: TRANSFER }]);
    // A merely reported transfer does not hold back other details.
    expect((await callback(h, 'Polygon', 'USDT')).status).toBe(200);
    expect(await prove(h, spark(quote), true)).toMatchObject(LIMITED);
    sendSpark(h);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
  });

  it('decides nothing while the viewer is unavailable or names no creation time', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    h.find.mockResolvedValueOnce({ kind: 'unavailable' });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    sendSpark(h, { createdAt: null });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
  });

  it('waits for the sender and holds back other details meanwhile', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { state: 'settling' });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    for (const [method, asset] of [
      ['Spark', 'BTC'],
      ['Polygon', 'USDT'],
    ] as const) {
      expect(await afterRest(callback(h, method, asset))).toMatchObject({
        body: { code: 'TEMPORARILY_UNAVAILABLE', retryAfter: 5 },
      });
    }
    // An unavailable viewer does not undo what was seen, and the window's end
    // neither: the request expires, the safety net still decides.
    h.find.mockResolvedValueOnce({ kind: 'unavailable' });
    expect(await afterRest(prove(h, spark(quote)))).toMatchObject(PENDING);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'settling' }]);
    h.clock.now = T0 + 300_000 + SHOP_V2_PROOF_WINDOW_MS;
    sendSpark(h);
    expect(await prove(h, spark(quote))).toMatchObject(EXPIRED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'settling' }]);
    await rereadShopSparkProofs(h.v2);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'accepted' }]);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it.each([
    ['one sat too few', { amountSats: 2099 }, 'amount'],
    ['one sat too many', { amountSats: 2101 }, 'amount'],
    ['an outgoing transfer', { incoming: false }, 'mismatch'],
    ['a transfer before the details', { createdAt: new Date(T0 - 1) }, 'time'],
    ['a transfer at expiryDate', { createdAt: new Date(T0 + 300_000) }, 'time'],
    ['a returned transfer', { state: 'returned' }, 'returned'],
  ] as const)('rejects %s', async (_name, over, reason) => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, over);
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason }]);
    expect(await stored(h)).toMatchObject({ status: 'open' });
    // A repeat gets the recorded result; the next callback issues a new quote at once.
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(h.find).toHaveBeenCalledTimes(1);
    sendSpark(h, { id: TRANSFER_2 });
    const next = await details(h, 'Spark', 'BTC');
    expect(next).not.toBe(quote);
    expect(await prove(h, spark(next, TRANSFER_2))).toEqual(accepted(TRANSFER_2));
  });

  it('accepts a transfer created at the first instant of the details', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { createdAt: new Date(T0) });
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
  });

  it('does not let a settling transfer of the wrong amount hold back other details', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { state: 'settling', amountSats: 1 });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect((await callback(h, 'Polygon', 'USDT')).status).toBe(200);
  });

  it('judges a transfer reported again under new details by all details of the payment', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { amountSats: 1 });
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    h.clock.now = T0 + 60_000;
    const next = await details(h, 'Spark', 'BTC');
    // The rejected one stays rejected under new details, for the same rule.
    expect(await prove(h, spark(next))).toMatchObject(REJECTED);
    const last = await details(h, 'Spark', 'BTC');
    // Sent while the first details were valid, reported under the last ones.
    sendSpark(h, { id: TRANSFER_2, createdAt: new Date(T0 + 30_000) });
    expect(await prove(h, spark(last, TRANSFER_2))).toEqual(accepted(TRANSFER_2));
  });

  it('still decides a transfer reported before the quote was rejected', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { state: 'settling' });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    sendSpark(h, { id: TRANSFER_2, amountSats: 1 });
    expect(await prove(h, spark(quote, TRANSFER_2))).toMatchObject(REJECTED);
    sendSpark(h);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it('holds a settling transfer reported under two details once and reads both later', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    const second = await moreDetails(h);
    sendSpark(h, { state: 'settling' });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(await prove(h, spark(second))).toMatchObject(PENDING);
    expect((await sparkProofs(h)).map((row) => row.status).sort()).toEqual([
      'reported',
      'settling',
    ]);
    h.clock.now += SHOP_V2_SPARK_REREAD_MS;
    await rereadShopSparkProofs(h.v2);
    expect((await sparkProofs(h)).map((row) => row.nextTryAt)).toEqual([
      new Date(h.clock.now + SHOP_V2_SPARK_REREAD_MS),
      new Date(h.clock.now + SHOP_V2_SPARK_REREAD_MS),
    ]);
    sendSpark(h);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    expect(await prove(h, spark(second))).toMatchObject(REJECTED);
  });

  it('rejects a transfer another quote or payment already used', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    const second = await moreDetails(h);
    sendSpark(h);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    expect(await prove(h, spark(second))).toMatchObject(REJECTED);
    await open(h, {
      id: OTHER_PAYMENT_ID,
      paymentHash: 'cd'.repeat(32),
      v2QuoteKey: uid(0x502),
    });
    const other = await moreDetails(h, { id: uid(0x702), paymentId: OTHER_PAYMENT_ID });
    expect(await prove(h, spark(other))).toMatchObject(REJECTED);
    expect(await stored(h, OTHER_PAYMENT_ID)).toMatchObject({ status: 'open' });
    expect(loggedEvents(warn).filter((row) => row['reason'] === 'used')).toHaveLength(2);
  });

  it('decides once when two requests for one quote run at the same time', async () => {
    const same = await ready('Spark', 'BTC');
    sendSpark(same.h);
    expect(
      await Promise.all([
        prove(same.h, spark(same.quote)),
        prove(same.h, spark(same.quote, TRANSFER.toUpperCase())),
      ]),
    ).toEqual([accepted(TRANSFER), accepted(TRANSFER)]);
    expect(same.h.find).toHaveBeenCalledTimes(2);
    expect(await receipts(same.h)).toEqual([]);

    const other = await ready('Spark', 'BTC');
    sendSpark(other.h, { amountSats: 1 });
    sendSpark(other.h, { id: TRANSFER_2 });
    const answers = await Promise.all([
      prove(other.h, spark(other.quote)),
      prove(other.h, spark(other.quote, TRANSFER_2)),
    ]);
    expect(answers).toMatchObject([REJECTED, accepted(TRANSFER_2)]);
    expect(await stored(other.h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it('accepts the payer although a stranger with the same quote sent a wrong transfer first', async () => {
    const h = v2Harness();
    await open(h);
    // Every client of the simplified flow gets the same details of a payment.
    const simplified = async (): Promise<string> =>
      String((await scan(h, { method: 'Spark', asset: 'BTC' })).body['quote']);
    const [payer, stranger] = [await simplified(), await simplified()];
    expect(stranger).toBe(payer);
    h.clock.now = T0 + 10_000;
    sendSpark(h, { id: TRANSFER_2, amountSats: 1 });
    expect(await prove(h, spark(stranger, TRANSFER_2), false, OTHER_CLIENT)).toMatchObject(
      REJECTED,
    );
    // The payer's transfer is not visible yet: never a refusal.
    expect(await prove(h, spark(payer))).toMatchObject(PENDING);
    sendSpark(h);
    expect(await prove(h, spark(payer))).toEqual(accepted(TRANSFER));
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    // The wrong transfer keeps its own result.
    expect(await prove(h, spark(stranger, TRANSFER_2), false, OTHER_CLIENT)).toMatchObject(
      REJECTED,
    );
  });

  it('keeps the first report of a payer although a stranger reported invented transfers', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    for (let n = 0; n < SHOP_V2_MAX_SPARK_REPORTS + 5; n += 1) {
      expect(await prove(h, spark(quote, invented(n)), false, OTHER_CLIENT)).toMatchObject(PENDING);
    }
    expect(await sparkProofs(h)).toHaveLength(SHOP_V2_MAX_SPARK_REPORTS);
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(await sparkProofs(h)).toHaveLength(SHOP_V2_MAX_SPARK_REPORTS + 1);
    sendSpark(h);
    // The payer never asks again: the stored transfer decides the report.
    await shopSparkTransferSeen(h.v2, TRANSFER);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it('rejects a transfer another container accepted at the same time', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    hookTx(h, 'updateSparkProof', (tx, id: string, values: Partial<ShopSparkProof>) =>
      values.status === 'accepted'
        ? Promise.resolve('conflict')
        : tx.updateSparkProof(id, values as never),
    );
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'used' }]);
    expect(await stored(h)).toMatchObject({ status: 'open' });
  });

  it('answers from the row it holds when an update changes nothing', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    hookTx(h, 'updateSparkProof', () => Promise.resolve(null));
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
  });

  it('stores at most twenty unseen transfer IDs per client and payment and always a seen one', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    const second = await moreDetails(h);
    const last = invented(SHOP_V2_MAX_SPARK_REPORTS);
    for (let n = 0; n <= SHOP_V2_MAX_SPARK_REPORTS; n += 1) {
      // Another quote of the payment does not give the client more room.
      const named = n % 2 === 0 ? quote : second;
      expect(await prove(h, spark(named, invented(n)), false, null)).toMatchObject(PENDING);
    }
    const rows = await sparkProofs(h);
    expect(rows).toHaveLength(SHOP_V2_MAX_SPARK_REPORTS);
    // The client is stored as a keyed hash, one for all of its reports.
    expect(new Set(rows.map((row) => row.clientRef)).size).toBe(1);
    expect(rows[0]?.clientRef).toMatch(/^[0-9a-f]{32}$/);
    sendSpark(h, { id: last });
    expect(await prove(h, spark(quote, last), false, null)).toEqual(accepted(last));
  });

  it('accepts a report until 15 minutes after expiryDate', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    h.clock.now = T0 + 300_000 + SHOP_V2_PROOF_WINDOW_MS;
    expect(await prove(h, spark(quote))).toMatchObject(EXPIRED);
    h.clock.now -= 1;
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
  });

  it('fails when the payment keeps moving between accounts, so the wallet repeats', async () => {
    const h = v2Harness();
    const row = await charge(h);
    await open(h, { posChargeId: row.id });
    const quote = await details(h, 'Spark', 'BTC');
    sendSpark(h);
    let reads = 0;
    hookTx(h, 'getPayment', async (tx, id: string) => {
      reads += 1;
      const payment = await tx.getPayment(id);
      return reads === 1 ? payment : { ...payment, accountId: uid(0x900 + reads) };
    });
    await expect(prove(h, spark(quote))).rejects.toThrow('Shop payment moved');
  });
});

describe('a Spark transfer that paid a Spark invoice', () => {
  /** An invoice of the shop's wallet over the price, with the memo its issuer writes. */
  function invoice(memo?: string): string {
    return encodeSparkInvoice({
      identityPublicKey: WALLET_PUBKEY,
      id: uuidV7(T0, new Uint8Array(10)),
      ...(memo === undefined ? {} : { memo }),
      amountSats: 2100,
    });
  }

  it.each([
    ['a repayment or gift', invoice(`zap:${'ab'.repeat(32)}`)],
    ['a member invoice without a memo', invoice()],
    ['a member invoice with a comment', invoice('Thanks')],
    ['a till charge', invoice(`pos:${uid(0x801)}`)],
    ['a Fond payout', invoice(`fond:${'cd'.repeat(32)}`)],
  ])('does not pay the purchase too: %s', async (_name, sparkInvoice) => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { sparkInvoice });
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'used' }]);
    expect(await stored(h)).toMatchObject({ status: 'open', paidBy: null });
    expect(await receipts(h)).toEqual([]);
    expect(events()).not.toContain('shop.payment.paid');
    // The refusal is recorded, and new details judge the transfer by the same rule.
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(h.find).toHaveBeenCalledTimes(1);
    const next = await details(h, 'Spark', 'BTC');
    expect(await prove(h, spark(next))).toMatchObject(REJECTED);
    // A transfer to the plain address still pays.
    sendSpark(h, { id: TRANSFER_2 });
    const last = await details(h, 'Spark', 'BTC');
    expect(await prove(h, spark(last, TRANSFER_2))).toEqual(accepted(TRANSFER_2));
  });

  it('holds back no other details while it settles', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { state: 'settling', sparkInvoice: invoice() });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'reported' }]);
    expect((await callback(h, 'Polygon', 'USDT')).status).toBe(200);
  });

  it('is refused by the safety net and by the wallet watch too', async () => {
    for (const decide of [
      (h: V2Harness) => rereadShopSparkProofs(h.v2),
      (h: V2Harness) => shopSparkTransferSeen(h.v2, TRANSFER),
    ]) {
      const { h, quote } = await ready('Spark', 'BTC');
      // Reported before the viewer shows it; nobody asks again.
      expect(await prove(h, spark(quote))).toMatchObject(PENDING);
      sendSpark(h, { sparkInvoice: invoice() });
      h.clock.now += SHOP_V2_SPARK_REREAD_MS;
      await decide(h);
      expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'used' }]);
      expect(await stored(h)).toMatchObject({ status: 'open' });
    }
  });

  it('is refused by two requests at the same time', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { sparkInvoice: invoice() });
    const answers = await Promise.all([prove(h, spark(quote)), prove(h, spark(quote))]);
    expect(answers).toMatchObject([REJECTED, REJECTED]);
    expect(await stored(h)).toMatchObject({ status: 'open' });
  });

  it.each(['the charge watch first', 'the proof first'])(
    'pays its own till charge once and raises no alert: %s',
    async (order) => {
      const h = v2Harness();
      const row = await charge(h);
      await open(h, { posChargeId: row.id });
      const quote = await details(h, 'Spark', 'BTC');
      h.clock.now = T0 + 15_000;
      sendSpark(h, { sparkInvoice: invoice(`pos:${row.id}`) });
      const watch = async (): Promise<void> => {
        expect(await h.shop.chargePaid(row, null, h.clock.now)).toMatchObject({ status: 'paid' });
      };
      if (order === 'the charge watch first') {
        await watch();
      }
      expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
      if (order === 'the proof first') {
        expect(await storedCharge(h)).toMatchObject({ status: 'pending' });
        await watch();
      }
      expect(await storedCharge(h)).toMatchObject({ status: 'paid' });
      expect(await stored(h)).toMatchObject({ status: 'ended', endReason: 'charge_paid' });
      expect(await receipts(h)).toEqual([]);
      expect(events().filter((event) => String(event).startsWith('shop.alert.'))).toEqual([]);
    },
  );
});

describe('a Spark transfer whose invoice the viewer does not return', () => {
  const OTHER_DEBTS = ['zap', 'member_invoice', 'pos_charge', 'fond_payout'] as const;

  /** What another crediting place does with a transfer. */
  function claim(
    h: V2Harness,
    debt: SparkDebt,
    transferId: string | null = TRANSFER,
  ): Promise<SparkClaimResult> {
    return h.store.transaction((tx) =>
      tx.sparkClaims.claim({
        debt,
        debtRef: 'another-debt',
        // The coordinator answers the bare bytes.
        transferId: transferId === null ? null : transferId.replaceAll('-', ''),
        receiverPubkey: debt === 'fond_payout' ? null : WALLET_PUBKEY,
        amountSats: 2100,
        sinceMs: T0,
        nowMs: h.clock.now,
      }),
    );
  }

  it.each(OTHER_DEBTS)('does not pay the purchase after it paid a %s', async (debt) => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    expect(await claim(h, debt)).toEqual({ kind: 'new' });
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'used' }]);
    expect(await stored(h)).toMatchObject({ status: 'open', paidBy: null });
    expect(events()).not.toContain('shop.payment.paid');
    expect(events()).toContain('shop.spark.rejected');
  });

  it.each(OTHER_DEBTS)('pays no %s after it paid the purchase', async (debt) => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    const taken = { kind: 'taken', debt: 'shop_payment', debtRef: PAYMENT_ID };
    expect(await claim(h, debt)).toEqual(taken);
    // A coordinator that names no transfer may mean this one.
    expect(await claim(h, debt, null)).toEqual(taken);
  });

  it('does not pay beside a debt of the same sats whose transfer the coordinator did not name', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    await claim(h, 'zap', null);
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await stored(h)).toMatchObject({ status: 'open' });
  });

  it('records no second receipt for a transfer another debt holds', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    await claim(h, 'zap');
    await patch(h, { status: 'paid', paidAt: new Date(h.clock.now), paidBy: 'lightning' });
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'used' }]);
    expect(await receipts(h)).toEqual([]);
  });

  it('keeps a transfer that came second for its payment', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    await patch(h, { status: 'paid', paidAt: new Date(h.clock.now), paidBy: 'lightning' });
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await receipts(h)).toMatchObject([{ kind: 'spark', ref: TRANSFER }]);
    expect(await claim(h, 'zap')).toMatchObject({ kind: 'taken', debtRef: PAYMENT_ID });
  });

  it('gives the claim back when the credit rolls back', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    hookTx(h, 'updatePayment', () => Promise.reject(new Error('db down')));
    await expect(prove(h, spark(quote))).rejects.toThrow('db down');
    expect(await claim(h, 'zap')).toEqual({ kind: 'new' });
  });

  it('is refused when the coordinator says it paid an invoice', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    h.debts.mockResolvedValue('debt');
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'used' }]);
    expect(h.debts).toHaveBeenCalledWith(
      {
        accountId: ACCOUNT_ID,
        walletPubkey: WALLET_PUBKEY,
        amountSats: 2100,
        transfer: expect.objectContaining({ id: TRANSFER }),
      },
      expect.any(Number),
    );
    expect(events()).not.toContain('shop.alert.spark_unassigned');
  });

  it.each([
    ['none', 'paid'],
    ['debt', 'open'],
  ] as const)(
    'waits while the coordinator cannot say, and asks it again a moment later: %s',
    async (answer, status) => {
      fakeTimers();
      const { h, quote } = await ready('Spark', 'BTC');
      sendSpark(h);
      h.debts.mockResolvedValueOnce('undecided');
      expect(await prove(h, spark(quote))).toMatchObject(PENDING);
      expect(await sparkProofs(h)).toMatchObject([{ status: 'settling', resolvedAt: null }]);
      h.debts.mockResolvedValueOnce(answer);
      await vi.advanceTimersByTimeAsync(SHOP_V2_DEBT_RETRY_MS - 1);
      expect(h.debts).toHaveBeenCalledTimes(1);
      expect(await stored(h)).toMatchObject({ status: 'open' });
      await vi.advanceTimersByTimeAsync(1);
      expect(h.debts).toHaveBeenCalledTimes(2);
      expect(await stored(h)).toMatchObject({ status });
      expect(await sparkProofs(h)).toMatchObject([{ resolvedAt: expect.any(Date) }]);
      // No person had to ask, no safety net found it, and nothing goes on.
      expect(events()).not.toContain('shop.defect.spark_proof_missed');
      await vi.advanceTimersByTimeAsync(SHOP_V2_SPARK_REST_MS);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('asks the coordinator again only once for a proof; then a request or the safety net does', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h);
    h.debts.mockResolvedValue('undecided');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    await vi.advanceTimersByTimeAsync(10 * SHOP_V2_DEBT_RETRY_MS);
    expect(h.debts).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    await vi.advanceTimersByTimeAsync(10 * SHOP_V2_DEBT_RETRY_MS);
    expect(h.debts).toHaveBeenCalledTimes(3);
    h.clock.now += SHOP_V2_SPARK_REREAD_MS;
    await rereadShopSparkProofs(h.v2);
    expect(h.debts).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
    h.debts.mockResolvedValue('none');
    h.clock.now += SHOP_V2_SPARK_REREAD_MS;
    await rereadShopSparkProofs(h.v2);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    expect(events()).toContain('shop.defect.spark_proof_missed');
  });

  it('asks again with one read for all reports of a transfer', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    const second = await moreDetails(h);
    sendSpark(h);
    h.debts.mockResolvedValueOnce('undecided').mockResolvedValueOnce('undecided');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(await prove(h, spark(second))).toMatchObject(PENDING);
    await vi.advanceTimersByTimeAsync(10 * SHOP_V2_DEBT_RETRY_MS);
    expect(h.findAll).toHaveBeenCalledTimes(1);
    expect(h.debts).toHaveBeenCalledTimes(3);
    const statuses = (await sparkProofs(h)).map((row) => row.status).sort();
    expect(statuses).toEqual(['accepted', 'rejected']);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it('asks again about a transfer that holds back no other details', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { createdAt: new Date(T0 - 1) });
    h.debts.mockResolvedValueOnce('undecided');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'reported' }]);
    await vi.advanceTimersByTimeAsync(SHOP_V2_DEBT_RETRY_MS);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'time' }]);
  });

  it('asks again when the event of the transfer met a coordinator that could not say', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    // A transfer nobody has seen plans nothing.
    expect(vi.getTimerCount()).toBe(0);
    sendSpark(h);
    h.debts.mockResolvedValueOnce('undecided');
    h.watch.mock.calls[0]![0].onTransfer(TRANSFER);
    await vi.advanceTimersByTimeAsync(0);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'settling' }]);
    await vi.advanceTimersByTimeAsync(SHOP_V2_DEBT_RETRY_MS);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    expect(events()).not.toContain('shop.defect.spark_proof_missed');
  });

  it('leaves a transfer only a periodic pass found to the safety net, which logs the missed event', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    sendSpark(h);
    h.debts.mockResolvedValueOnce('undecided');
    await shopSparkTransferSeen(h.v2, TRANSFER, true);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'settling' }]);
    expect(vi.getTimerCount()).toBe(0);
    await rereadShopSparkProofs(h.v2);
    h.clock.now += SHOP_V2_SPARK_REREAD_MS;
    await rereadShopSparkProofs(h.v2);
    expect(await stored(h)).toMatchObject({ status: 'paid' });
    expect(events()).toContain('shop.defect.spark_proof_missed');
  });

  it('asks the coordinator only about an incoming, final transfer over the price', async () => {
    for (const over of [
      { amountSats: 2099 },
      { incoming: false },
      { state: 'settling' },
      { state: 'returned' },
      { createdAt: null },
    ] as const) {
      const { h, quote } = await ready('Spark', 'BTC');
      sendSpark(h, over);
      await prove(h, spark(quote));
      expect(h.debts).not.toHaveBeenCalled();
    }
  });

  it('refuses a transfer with an invoice the api did not issue and tells the operator of it', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { sparkInvoice: 'spark1foreign' });
    h.debts.mockResolvedValue('foreign');
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    const [proof] = await sparkProofs(h);
    expect(proof).toMatchObject({ status: 'rejected', reason: 'used', transferId: TRANSFER });
    expect(
      loggedEvents(warn).filter((event) => event['event'] === 'shop.alert.spark_unassigned'),
    ).toMatchObject([{ paymentId: PAYMENT_ID, sparkProofId: proof!.id }]);
    expect(await stored(h)).toMatchObject({ status: 'open' });
  });
});

describe('races between two ways to pay', () => {
  /** A payment with Spark and Polygon details, fifteen seconds later. */
  async function both(): Promise<{ h: V2Harness; sparkQuote: string; evmQuote: string }> {
    const h = v2Harness();
    await open(h);
    const sparkQuote = await details(h, 'Spark', 'BTC');
    const evmQuote = await details(h);
    h.clock.now = T0 + 15_000;
    sendSpark(h);
    await sendEvm(h, evmQuote, HASH);
    return { h, sparkQuote, evmQuote };
  }

  it('records the Lightning payment of Orchestra after Spark paid an accepted order', async () => {
    const { h, sparkQuote, evmQuote } = await both();
    orderOnSubmit(h, 'swapping');
    expect(await prove(h, evm(evmQuote, { tx: HASH }))).toEqual(accepted(HASH));
    h.clock.now += 1_000;
    expect(await prove(h, spark(sparkQuote))).toEqual(accepted(TRANSFER));
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    expect(await h.shop.applySettlement(PAYMENT_ID, true, h.clock.now)).toBeNull();
    // The notice comes too, twice: one row, one alert.
    expect(await h.shop.settleNotice(PAYMENT_HASH)).toBe(true);
    expect(await h.shop.settleNotice(PAYMENT_HASH)).toBe(true);
    expect(await receipts(h)).toMatchObject([
      { kind: 'lightning', ref: PAYMENT_HASH, amountSats: 2100 },
    ]);
    expect(events().filter((event) => event === 'shop.alert.second_payment')).toHaveLength(1);
    expect(events().filter((event) => event === 'shop.payment.paid')).toHaveLength(1);
    expect(await stored(h)).toMatchObject({ paidBy: 'spark', nextSettleAt: null });
    // The order still completes and its proof keeps its answer.
    expect(await prove(h, evm(evmQuote, { tx: HASH }))).toEqual(accepted(HASH));
  });

  it('rejects an EVM deposit after Spark paid once it is seen, and follows its order', async () => {
    for (const status of ['completed', 'refunded']) {
      const { h, sparkQuote, evmQuote } = await both();
      expect(await prove(h, spark(sparkQuote))).toEqual(accepted(TRANSFER));
      // Not seen yet: never a refusal.
      const receipt = h.rpc['eth_getTransactionReceipt']!;
      h.rpc['eth_getTransactionReceipt'] = () => ({ result: null });
      expect(await prove(h, evm(evmQuote, { tx: HASH }))).toMatchObject(PENDING);
      h.rpc['eth_getTransactionReceipt'] = receipt;
      orderOnSubmit(h, 'swapping');
      expect(await prove(h, evm(evmQuote, { tx: HASH }))).toMatchObject(REJECTED);
      const [proof] = await proofsOf(h);
      expect(proof).toMatchObject({ providerOrder: 'order-1' });
      await orderStatus(h, proof!.id, status);
      expect((await getProof(h, proof!.id))?.orderStatus).toBe(status);
      expect(await prove(h, evm(evmQuote, { tx: HASH }))).toMatchObject(REJECTED);
      expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    }
  });

  it('decides an EVM proof by its own order when the payment was paid over Lightning', async () => {
    for (const [status, answer] of [
      ['completed', accepted(HASH)],
      ['refunded', REJECTED],
    ] as const) {
      const { h, evmQuote } = await both();
      expect(await h.shop.settleNotice(PAYMENT_HASH)).toBe(true);
      orderOnSubmit(h, 'swapping');
      expect(await prove(h, evm(evmQuote, { tx: HASH }))).toMatchObject(PENDING);
      const [proof] = await proofsOf(h);
      await orderStatus(h, proof!.id, status);
      expect(await prove(h, evm(evmQuote, { tx: HASH }))).toMatchObject(answer as object);
    }
  });

  it('rejects and records a Spark transfer after the payment was paid by Lightning', async () => {
    const { h, sparkQuote } = await both();
    expect(await h.shop.settleNotice(PAYMENT_HASH)).toBe(true);
    const settled = h.transfers.get(TRANSFER)!;
    h.transfers.delete(TRANSFER);
    expect(await prove(h, spark(sparkQuote))).toMatchObject(PENDING);
    h.transfers.set(TRANSFER, settled);
    expect(await prove(h, spark(sparkQuote))).toMatchObject(REJECTED);
    expect(await prove(h, spark(sparkQuote))).toMatchObject(REJECTED);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'double' }]);
    expect(await receipts(h)).toMatchObject([{ kind: 'spark', ref: TRANSFER }]);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'lightning' });
    expect(events()).toContain('shop.alert.second_payment');
  });

  it('records the Spark invoice of the till charge that is paid after a proof paid the sale, once', async () => {
    const h = v2Harness();
    const row = await charge(h, { sparkInvoice: 'spark1till' });
    await open(h, { posChargeId: row.id });
    const quote = await details(h, 'Spark', 'BTC');
    h.clock.now = T0 + 15_000;
    sendSpark(h);
    // Nothing is read on before a proof paid the sale.
    expect(await h.shop.chargesPaidBySpark(T0)).toEqual([]);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    const [watched] = await h.shop.chargesPaidBySpark(T0);
    expect(watched).toMatchObject({ id: row.id, status: 'paid' });
    // The coordinator answers the bare bytes, on every tick.
    const second = TRANSFER_2.replaceAll('-', '');
    expect(await h.shop.chargePaid(watched!, null, h.clock.now, second)).toBeNull();
    expect(await h.shop.chargePaid(watched!, null, h.clock.now, second)).toBeNull();
    expect(await receipts(h)).toMatchObject([{ kind: 'spark', ref: TRANSFER_2, amountSats: 2100 }]);
    expect(events().filter((event) => event === 'shop.alert.second_payment')).toHaveLength(1);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    // Not any more after the watch time of the charge.
    expect(await h.shop.chargesPaidBySpark(row.expiresAt.getTime())).toEqual([]);
  });

  it('alerts once when the coordinator names no transfer for the till invoice of a proven sale', async () => {
    const h = v2Harness();
    const row = await charge(h, { sparkInvoice: 'spark1till' });
    await open(h, { posChargeId: row.id });
    const quote = await details(h, 'Spark', 'BTC');
    h.clock.now = T0 + 15_000;
    sendSpark(h);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    expect(await h.shop.chargePaid(row, null, h.clock.now)).toBeNull();
    expect(await h.shop.chargePaid(row, null, h.clock.now)).toBeNull();
    // It can be the proven transfer itself, so it is no certain second receipt.
    expect(await receipts(h)).toEqual([]);
    expect(events().filter((event) => event === 'spark.alert.transfer_claimed')).toHaveLength(1);
  });

  it('records the till invoice beside a payment the BOLT11 paid, also without a named transfer', async () => {
    const h = v2Harness();
    const row = await charge(h, { sparkInvoice: 'spark1till' });
    await open(h, { posChargeId: row.id });
    expect(await h.shop.settleNotice(PAYMENT_HASH)).toBe(true);
    expect(await h.shop.chargesPaidBySpark(T0)).toEqual([]);
    expect(await h.shop.chargePaid(row, null, h.clock.now)).toBeNull();
    expect(await receipts(h)).toMatchObject([{ kind: 'spark', ref: row.id }]);
  });

  it('records the second of two Spark transfers', async () => {
    const { h, sparkQuote } = await both();
    const second = await moreDetails(h);
    sendSpark(h, { id: TRANSFER_2 });
    expect(await prove(h, spark(sparkQuote))).toEqual(accepted(TRANSFER));
    expect(await prove(h, spark(second, TRANSFER_2))).toMatchObject(REJECTED);
    expect(await prove(h, spark(second, TRANSFER_2))).toMatchObject(REJECTED);
    expect(await receipts(h)).toMatchObject([{ kind: 'spark', ref: TRANSFER_2 }]);
    // The refunded transfer pays no other payment of the shop either.
    await open(h, { id: OTHER_PAYMENT_ID, paymentHash: 'cd'.repeat(32), v2QuoteKey: uid(0x502) });
    const other = await moreDetails(h, { id: uid(0x702), paymentId: OTHER_PAYMENT_ID });
    expect(await prove(h, spark(other, TRANSFER_2))).toMatchObject(REJECTED);
    expect(await stored(h, OTHER_PAYMENT_ID)).toMatchObject({ status: 'open' });
  });

  it('stops reading the BOLT11 of a payment paid by Spark after its final read', async () => {
    const { h, sparkQuote } = await both();
    await prove(h, spark(sparkQuote));
    const { bolt11ExpiresAt } = await stored(h);
    const finalMs = bolt11ExpiresAt.getTime() + SHOP_FINAL_SETTLE_DELAY_MS;
    expect(await h.shop.applySettlement(PAYMENT_ID, false, finalMs - 1)).toBe(finalMs);
    expect(await h.shop.applySettlement(PAYMENT_ID, false, finalMs)).toBeNull();
    expect(await stored(h)).toMatchObject({ status: 'paid', nextSettleAt: null, closedAt: null });
  });

  it.each<ShopEndReason>(['window', 'replaced', 'superseded', 'cancelled', 'charge_paid'])(
    'pays a payment that ended as %s',
    async (endReason) => {
      const { h, sparkQuote } = await both();
      await patch(h, { status: 'ended', endReason, endedAt: new Date(h.clock.now) });
      expect(await prove(h, spark(sparkQuote))).toEqual(accepted(TRANSFER));
      expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark', endReason: null });
    },
  );

  it('leaves a cancelled till charge cancelled and alerts', async () => {
    const h = v2Harness();
    const row = await charge(h);
    await open(h, { posChargeId: row.id });
    const quote = await details(h, 'Spark', 'BTC');
    h.clock.now = T0 + 15_000;
    await h.shop.cancelCharge(ACCOUNT_ID, h.clock.now);
    sendSpark(h);
    expect(await prove(h, spark(quote))).toEqual(accepted(TRANSFER));
    expect(await storedCharge(h)).toMatchObject({ status: 'cancelled' });
    expect(events()).toContain('shop.alert.cancelled_settled');
  });

  it('keeps the record of a transfer that reached a closed payment', async () => {
    const { h, sparkQuote } = await both();
    await patch(h, { status: 'ended', endReason: 'window', closedAt: new Date(h.clock.now) });
    expect(await prove(h, spark(sparkQuote))).toEqual(accepted(TRANSFER));
    expect(await stored(h)).toMatchObject({ status: 'ended' });
    expect(await sparkProofs(h)).toMatchObject([{ status: 'accepted' }]);
    expect(events()).toContain('shop.alert.late_deposit');
  });
});

describe('a settling transfer that another request meets', () => {
  const CONFIRMING = { status: 503, body: { code: 'TEMPORARILY_UNAVAILABLE', retryAfter: 5 } };

  /** A payment whose other details a settling transfer holds back; no event tells of its end. */
  async function settling(): Promise<{ h: V2Harness; quote: string }> {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { state: 'settling' });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(h.find).toHaveBeenCalledTimes(1);
    return { h, quote };
  }

  /** The callback of another payer, with a scan and an address of their own. */
  function otherPayer(h: V2Harness): ReturnType<typeof callback> {
    const own = { quote: OTHER_SCAN_QUOTE };
    return callback(h, 'Polygon', 'USDT', own, undefined, OTHER_CLIENT);
  }

  /** The status request. */
  async function status(h: V2Harness, wait: string): ReturnType<typeof read> {
    return read(await h.v2.status(PAYMENT_ID, query({ wait })));
  }

  /** Let the next read of the wallet wait until the test releases it. */
  function holdRead(h: V2Harness): () => void {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = h.findAll.getMockImplementation()!;
    h.findAll.mockImplementationOnce(async (...args) => {
      await gate;
      return inner(...args);
    });
    return release;
  }

  it('is found returned by the callback of another payer, who gets details at once', async () => {
    const { h, quote } = await settling();
    expect(await otherPayer(h)).toMatchObject(CONFIRMING);
    sendSpark(h, { state: 'returned' });
    expect(await afterRest(otherPayer(h))).toMatchObject({ status: 200 });
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'returned' }]);
    expect(await prove(h, spark(quote))).toMatchObject(REJECTED);
    expect(events()).not.toContain('shop.defect.spark_proof_missed');
  });

  it('is found returned by a scan, whose answer does not wait for the read', async () => {
    const { h } = await settling();
    sendSpark(h, { state: 'returned' });
    const release = holdRead(h);
    const changes = h.store.signal.subscribe(PAYMENT_ID);
    // No timer moves here: the answer needs neither the read nor its deadline.
    expect(await scan(h, {}, undefined, OTHER_CLIENT)).toMatchObject({
      status: 200,
      body: { version: 2, tag: 'payRequest' },
    });
    await vi.waitFor(() => expect(h.findAll).toHaveBeenCalledTimes(1));
    expect(await sparkProofs(h)).toMatchObject([{ status: 'settling' }]);
    release();
    expect(await changes.wait(1_000)).toBe(true);
    changes.close();
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'returned' }]);
    expect(await otherPayer(h)).toMatchObject({ status: 200 });
    expect(h.findAll).toHaveBeenCalledTimes(1);
  });

  it('is found returned by a held status request, which reads once and holds on', async () => {
    const { h } = await settling();
    sendSpark(h, { state: 'returned' });
    const held = status(h, '25');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'returned' }]);
    expect(await otherPayer(h)).toMatchObject({ status: 200 });
    expect(h.findAll).toHaveBeenCalledTimes(1);
    expect(await h.shop.settleNotice(PAYMENT_HASH)).toBe(true);
    expect(await held).toMatchObject({ body: { status: 'Completed' } });
  });

  it('completes a status request, held or not, when the transfer became final', async () => {
    for (const wait of ['25', '0']) {
      const { h } = await settling();
      sendSpark(h);
      expect(await status(h, wait)).toMatchObject({ body: { status: 'Completed' } });
      expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
      vi.useRealTimers();
    }
  });

  it('does not refuse the signed transaction of another payer once it was returned', async () => {
    fakeTimers();
    const { h, quote } = await ready();
    const sparkQuote = await details(h, 'Spark', 'BTC');
    sendSpark(h, { state: 'settling' });
    expect(await prove(h, spark(sparkQuote))).toMatchObject(PENDING);
    const { hex } = await signed(h, quote);
    sendSpark(h, { state: 'returned' });
    expect(await prove(h, evm(quote, { hex }))).toMatchObject(PENDING);
    expect(rpcMethods(h)).toContain('eth_sendRawTransaction');
  });

  it('is read once for all requests that ask meanwhile, and again only after a rest', async () => {
    const { h, quote } = await settling();
    const all = (): Promise<unknown>[] =>
      Array.from({ length: 10 }, () => [
        otherPayer(h),
        callback(h, 'Lightning', 'BTC'),
        scan(h),
        status(h, '0'),
        prove(h, spark(quote)),
      ]).flat();
    const release = holdRead(h);
    const first = all();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.findAll).toHaveBeenCalledTimes(1);
    release();
    await Promise.all(first);
    const second = all();
    await vi.advanceTimersByTimeAsync(SHOP_V2_SPARK_REST_MS - 1);
    expect(h.findAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.findAll).toHaveBeenCalledTimes(2);
    await Promise.all(second);
    expect(h.findAll).toHaveBeenCalledTimes(2);
  });

  it('answers a callback from the store when the read takes too long or fails', async () => {
    const { h } = await settling();
    sendSpark(h, { state: 'returned' });
    const release = holdRead(h);
    const slow = otherPayer(h);
    await vi.advanceTimersByTimeAsync(SHOP_V2_COMPARE_WAIT_MS);
    expect(await slow).toMatchObject(CONFIRMING);
    // The read runs on and still decides the transfer.
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await otherPayer(h)).toMatchObject({ status: 200 });

    const failed = await settling();
    failed.h.findAll.mockRejectedValueOnce(new Error('down'));
    expect(await otherPayer(failed.h)).toMatchObject(CONFIRMING);
    expect(events()).toContain('shop.spark.read_failed');
    sendSpark(failed.h, { state: 'returned' });
    expect(await afterRest(otherPayer(failed.h))).toMatchObject({ status: 200 });
  });

  it('causes no read by itself: no timer waits for its end', async () => {
    const { h } = await settling();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(h.find).toHaveBeenCalledTimes(1);
    expect(h.findAll).not.toHaveBeenCalled();
  });

  it('is compared before v1 judges a signed transaction, not for a hash or over the limit', async () => {
    const { h } = await settling();
    await h.store.transaction((tx) => tx.insertQuote(quoteRow({ id: uid(0x7a1) })));
    sendSpark(h, { state: 'returned' });
    const v1 = { quote: uid(0x7a1), method: 'Polygon', asset: 'USDT' };
    expect(await prove(h, { ...v1, tx: HASH })).toBeNull();
    expect(await prove(h, { ...v1, hex: '0x00' }, true)).toBeNull();
    const stranger = { ...SHOP, id: OTHER_ACCOUNT_ID };
    expect(
      await handleShopProofV2(h.v2, stranger, query({ ...v1, hex: '0x00' }), false, CLIENT),
    ).toBeNull();
    expect(h.findAll).not.toHaveBeenCalled();
    expect(await prove(h, { ...v1, hex: '0x00' })).toBeNull();
    expect(await sparkProofs(h)).toMatchObject([{ status: 'rejected', reason: 'returned' }]);
  });
});

describe('confirmSparkTransfers', () => {
  /** An open page that compares the payment; `isOver` says whether every source answered. */
  function page(h: V2Harness): { isOver: () => boolean; leave: () => void } {
    const left = new AbortController();
    let over = false;
    void confirmSparkTransfers(h.v2, PAYMENT_ID, left.signal).then(() => {
      over = true;
    });
    return { isOver: () => over, leave: () => left.abort() };
  }

  it('reads the store only while no transfer is undecided', async () => {
    const { h } = await ready('Spark', 'BTC');
    await confirmSparkTransfers(h.v2, PAYMENT_ID, new AbortController().signal);
    expect(h.findAll).not.toHaveBeenCalled();
  });

  it('finds a reported transfer that became final without its event', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    sendSpark(h);
    await confirmSparkTransfers(h.v2, PAYMENT_ID, new AbortController().signal);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it('asks again until the network and the coordinator answered', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    sendSpark(h);
    h.findAll.mockRejectedValueOnce(new Error('down'));
    h.findAll.mockResolvedValueOnce(new Map([[TRANSFER, { kind: 'unavailable' }]]));
    h.debts.mockResolvedValueOnce('undecided');
    const { isOver } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(events()).toContain('shop.spark.read_failed');
    await vi.advanceTimersByTimeAsync(SHOP_V2_SPARK_REST_MS);
    expect(h.findAll).toHaveBeenCalledTimes(2);
    expect(isOver()).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * SHOP_V2_SPARK_REST_MS);
    expect(h.debts).toHaveBeenCalledTimes(1);
    expect(isOver()).toBe(false);
    await vi.advanceTimersByTimeAsync(4 * SHOP_V2_SPARK_REST_MS);
    expect(isOver()).toBe(true);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it('takes one read more when the running one had begun without the reported transfers', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { id: TRANSFER_2, state: 'settling' });
    expect(await prove(h, spark(quote, TRANSFER_2))).toMatchObject(PENDING);
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = h.findAll.getMockImplementation()!;
    h.findAll.mockImplementationOnce(async (...args) => {
      await gate;
      return inner(...args);
    });
    void h.v2.status(PAYMENT_ID, query({ wait: '25' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.findAll.mock.calls.map((call) => call[1])).toEqual([[TRANSFER_2]]);
    const { isOver } = page(h);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(isOver()).toBe(false);
    await vi.advanceTimersByTimeAsync(SHOP_V2_SPARK_REST_MS);
    expect(h.findAll.mock.calls[1]?.[1]).toHaveLength(2);
    expect(isOver()).toBe(true);
  });

  it('stops asking once the page left', async () => {
    fakeTimers();
    const { h, quote } = await ready('Spark', 'BTC');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    h.findAll.mockRejectedValue(new Error('down'));
    const { isOver, leave } = page(h);
    await vi.advanceTimersByTimeAsync(0);
    leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(isOver()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.findAll).toHaveBeenCalledTimes(1);
  });
});

describe('Spark transfers that arrive without a request', () => {
  it('decides an undecided transfer when the wallet worker stored it', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    sendSpark(h);
    await shopSparkTransferSeen(h.v2, TRANSFER_2);
    expect(h.find).toHaveBeenCalledTimes(1);
    await shopSparkTransferSeen(h.v2, TRANSFER.toUpperCase());
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    await shopSparkTransferSeen(h.v2, TRANSFER);
    expect(h.find).toHaveBeenCalledTimes(2);
    expect(events()).not.toContain('shop.defect.spark_proof_missed');
  });

  it('decides a transfer when the event stream of its wallet tells of it', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    expect(h.watch).toHaveBeenCalledTimes(1);
    const watch = h.watch.mock.calls[0]![0];
    expect(watch).toMatchObject({
      accountId: ACCOUNT_ID,
      walletPubkey: WALLET_PUBKEY,
      paymentId: PAYMENT_ID,
      untilMs: T0 + 300_000 + SHOP_V2_PROOF_WINDOW_MS,
    });
    sendSpark(h);
    watch.onTransfer(TRANSFER_2);
    watch.onTransfer(TRANSFER);
    await vi.waitFor(async () => expect((await stored(h)).status).toBe('paid'));
    await vi.waitFor(() => expect(h.unwatch).toHaveBeenCalledWith(WALLET_PUBKEY, PAYMENT_ID));
    expect(events()).not.toContain('shop.defect.spark_proof_missed');
  });

  it('reads every undecided transfer each time the stream opens, then lets it go', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote, TRANSFER_2));
    await prove(h, spark(quote));
    sendSpark(h);
    const watch = h.watch.mock.calls[0]![0];
    h.watch.mockClear();
    watch.onConnected();
    await vi.waitFor(() => expect(h.watch).toHaveBeenCalledTimes(1));
    expect(h.findAll).toHaveBeenCalledTimes(1);
    expect([...h.findAll.mock.calls[0]![1]].sort()).toEqual([TRANSFER, TRANSFER_2]);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
    // The other report stays undecided until a double payment under it is seen.
    expect(h.unwatch).not.toHaveBeenCalled();
    sendSpark(h, { id: TRANSFER_2 });
    watch.onConnected();
    await vi.waitFor(() => expect(h.unwatch).toHaveBeenCalledTimes(1));
    watch.onConnected();
    await vi.waitFor(() => expect(h.unwatch).toHaveBeenCalledTimes(2));
    expect(h.findAll).toHaveBeenCalledTimes(2);
  });

  it('reads a new report again when the stream was already open', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    h.watch.mockReturnValue(true);
    // The transfer becomes final after the read and before the report is stored.
    h.find.mockImplementationOnce(async () => {
      sendSpark(h);
      return { kind: 'not_found' };
    });
    expect(await prove(h, spark(quote))).toMatchObject(PENDING);
    await vi.waitFor(async () => expect((await stored(h)).status).toBe('paid'));
  });

  it('does not read a repeated report twice, and logs a failed event read', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    h.watch.mockReturnValue(true);
    await prove(h, spark(quote));
    expect(h.findAll).not.toHaveBeenCalled();
    h.findAll.mockRejectedValueOnce(new Error('down'));
    h.watch.mock.calls[0]![0].onTransfer(TRANSFER);
    await vi.waitFor(() => expect(events()).toContain('shop.spark.read_failed'));
  });

  it('follows a settling transfer for a day longer', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { state: 'settling' });
    await prove(h, spark(quote));
    expect(h.watch.mock.calls[0]![0].untilMs).toBe(
      T0 + 300_000 + SHOP_V2_PROOF_WINDOW_MS + 86_400_000,
    );
  });

  it('follows the undecided transfers of an earlier process again after a start', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    await prove(h, spark(quote, TRANSFER_2));
    h.watch.mockClear();
    // Not due yet: they are followed, not read.
    await rereadShopSparkProofs(h.v2);
    expect(h.watch).toHaveBeenCalledTimes(1);
    expect(h.findAll).not.toHaveBeenCalled();
    await rereadShopSparkProofs(h.v2);
    expect(h.watch).toHaveBeenCalledTimes(1);
  });

  it('calls what the first run decides a catch-up, not a defect', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    sendSpark(h);
    h.clock.now += SHOP_V2_SPARK_REREAD_MS;
    await rereadShopSparkProofs(h.v2);
    expect(await stored(h)).toMatchObject({ status: 'paid' });
    expect(events()).not.toContain('shop.defect.spark_proof_missed');
  });

  it('logs a defect when only the periodic pass of the wallet worker finds the transfer', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    sendSpark(h);
    await shopSparkTransferSeen(h.v2, TRANSFER, true);
    expect(await stored(h)).toMatchObject({ status: 'paid' });
    expect(events()).toContain('shop.defect.spark_proof_missed');
  });

  it('logs a defect when only the safety net finds the result', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    sendSpark(h);
    h.clock.now += SHOP_V2_SPARK_REREAD_MS - 1;
    await rereadShopSparkProofs(h.v2);
    expect(await stored(h)).toMatchObject({ status: 'open' });
    h.clock.now += 1;
    await rereadShopSparkProofs(h.v2);
    expect(await stored(h)).toMatchObject({ status: 'paid' });
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({
        event: 'shop.defect.spark_proof_missed',
        paymentId: PAYMENT_ID,
        status: 'accepted',
      }),
    );
  });

  it('finds a real transfer behind invented ones with one read of the wallet', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    for (let n = 0; n < 10; n += 1) {
      await prove(h, spark(quote, invented(n)), false, OTHER_CLIENT);
    }
    h.clock.now += 1_000;
    await prove(h, spark(quote));
    sendSpark(h);
    h.clock.now += SHOP_V2_SPARK_REREAD_MS;
    await rereadShopSparkProofs(h.v2);
    expect(h.findAll).toHaveBeenCalledTimes(1);
    expect(h.findAll.mock.calls[0]?.[1]).toHaveLength(11);
    expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'spark' });
  });

  it('gives a settling transfer its event stream after fifty other shops got theirs', async () => {
    fakeTimers();
    const h = v2Harness();
    const followed: string[] = [];
    const viewer = {
      watchTransfers: ({ walletPubkey }: { walletPubkey: string }) => {
        followed.push(walletPubkey);
        return new Promise<void>(() => undefined);
      },
    } as unknown as SparkViewer;
    const { watch, unwatch } = viewerShopSpark({ viewer, now: () => h.clock.now });
    const v2 = new ShopPaymentsV2(h.shop, { ...h.v2.spark, watch, unwatch }, h.debts);
    const wallet = (n: number): string => `02${n.toString(16).padStart(64, '0')}`;
    const report = async (n: number, transferId: string, client: string): Promise<void> => {
      const paymentId = uid(0x1000 + n);
      const accountId = uid(0x1100 + n);
      await open(h, {
        id: paymentId,
        accountId,
        paymentHash: n.toString(16).padStart(64, '0'),
        v2QuoteKey: uid(0x1200 + n),
        walletPubkey: wallet(n),
      });
      const quote = await moreDetails(h, { id: uid(0x1300 + n), paymentId, closedAt: null });
      const shop = { ...SHOP, id: accountId };
      const asked = query(spark(quote, transferId));
      const response = await handleShopProofV2(v2, shop, asked, false, client);
      expect(response?.status).toBe(503);
    };
    h.clock.now = T0 + 10_000;
    for (let n = 0; n < 50; n += 1) {
      await report(n, invented(n), CLIENT);
    }
    sendSpark(h, { state: 'settling' });
    await report(50, TRANSFER, OTHER_CLIENT);
    await vi.advanceTimersByTimeAsync(0);
    expect(followed).toEqual(Array.from({ length: 51 }, (_, n) => wallet(n)));
  });

  it('reads the wallets of at most four payments in one run and the rest in the next', async () => {
    const h = v2Harness();
    for (let n = 0; n < 5; n += 1) {
      const paymentId = uid(0x900 + n);
      await open(h, {
        id: paymentId,
        accountId: uid(0x910 + n),
        paymentHash: n.toString(16).padStart(64, '0'),
        v2QuoteKey: uid(0x920 + n),
      });
      const quoteId = await moreDetails(h, { id: uid(0x930 + n), paymentId });
      await h.store.transaction((tx) =>
        tx.insertSparkProof({
          id: uid(0x940 + n),
          paymentId,
          quoteId,
          transferId: invented(n),
          status: 'reported',
          reason: null,
          nextTryAt: new Date(T0 + n),
          giveUpAt: new Date(T0 + 900_000),
          resolvedAt: null,
          createdAt: new Date(T0),
          clientRef: null,
        }),
      );
    }
    h.clock.now = T0 + 10_000;
    await rereadShopSparkProofs(h.v2);
    expect(h.findAll).toHaveBeenCalledTimes(4);
    await rereadShopSparkProofs(h.v2);
    expect(h.findAll).toHaveBeenCalledTimes(5);
    expect(h.findAll.mock.calls[4]?.[1]).toEqual([invented(4)]);
  });

  it('stops reading an unseen transfer at the end of the proof window', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    h.clock.now += SHOP_V2_SPARK_REREAD_MS;
    await rereadShopSparkProofs(h.v2);
    const endMs = T0 + 300_000 + SHOP_V2_PROOF_WINDOW_MS;
    expect(await sparkProofs(h)).toMatchObject([
      { nextTryAt: new Date(h.clock.now + SHOP_V2_SPARK_REREAD_MS) },
    ]);
    h.clock.now = endMs;
    await rereadShopSparkProofs(h.v2);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'reported', nextTryAt: null }]);
    expect(events()).toContain('shop.spark.unseen');
    expect(events()).not.toContain('shop.alert.spark_unread');
    expect(events()).not.toContain('shop.defect.spark_proof_missed');
  });

  it('alerts when the last read of a reported transfer failed, because the sats can be at the shop', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    await prove(h, spark(quote));
    h.clock.now = T0 + 300_000 + SHOP_V2_PROOF_WINDOW_MS;
    h.findAll.mockResolvedValueOnce(new Map([[TRANSFER, { kind: 'unavailable' }]]));
    await rereadShopSparkProofs(h.v2);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'reported', nextTryAt: null }]);
    expect(events()).toContain('shop.alert.spark_unread');
    expect(events()).not.toContain('shop.spark.unseen');
  });

  it('alerts when a seen transfer still settles a day after the window', async () => {
    const { h, quote } = await ready('Spark', 'BTC');
    sendSpark(h, { state: 'settling' });
    await prove(h, spark(quote));
    h.clock.now = T0 + 300_000 + SHOP_V2_PROOF_WINDOW_MS;
    await rereadShopSparkProofs(h.v2);
    expect(await sparkProofs(h)).toMatchObject([{ nextTryAt: expect.any(Date) }]);
    h.clock.now += 86_400_000;
    await rereadShopSparkProofs(h.v2);
    expect(await sparkProofs(h)).toMatchObject([{ status: 'settling', nextTryAt: null }]);
    expect(events()).toContain('shop.alert.spark_unresolved');
  });
});
