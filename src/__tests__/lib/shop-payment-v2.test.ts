import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { recommendedMinFee } from '@/lib/evm-transfer';
import { POS_CHARGE_TTL_MS, type PosCharge } from '@/lib/pos-charge';
import {
  SHOP_ASSETS,
  SHOP_HISTORY_INTERVAL_MS,
  SHOP_MAX_WAITING_REQUESTS,
  SHOP_METHODS,
  SHOP_NOTICE_GRACE_MS,
  markPaymentPaid,
  paymentSeen,
} from '@/lib/shop-payment';
import type { ShopSparkProof } from '@/lib/shop-payment-store';
import {
  SHOP_V2_MAX_DETAILS,
  ShopPaymentsV2,
  isShopV2,
  repeatedShopV2Key,
  shopV2Error,
  type ShopV2Code,
} from '@/lib/shop-payment-v2';
import { encodeSparkAddress } from '@/lib/spark-address';
import {
  ACCOUNT_ID,
  OFFER_USDT,
  OTHER_ACCOUNT_ID,
  PAYMENT_HASH,
  PAYMENT_ID,
  QUOTE_ID,
  T0,
  loggedEvents,
  offerRow,
  proofRow,
  quoteRow,
  txHash,
  uid,
} from '@/__tests__/helpers/shop-proof-fixture';
import {
  CLIENT,
  METADATA,
  OTHER_CLIENT,
  OTHER_SCAN_QUOTE,
  QUOTE_KEY,
  SCAN_QUOTE,
  SHOP,
  TRANSFER,
  USER,
  callback,
  hookTx,
  open,
  orchestraQuote,
  query,
  read,
  scan,
  scanQuote,
  stored,
  v2Harness,
  type V2Answer,
  type V2Harness,
} from '@/__tests__/helpers/shop-v2-fixture';
import { LNURL_SERVER, WALLET_PUBKEY } from '@/__tests__/helpers/wallet-lnurl';

const BASE = LNURL_SERVER.publicBaseUrl;
const WINDOW_END = new Date(T0 + 300_000).toISOString();

let warn: MockInstance;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Names of the logged events. */
function events(): unknown[] {
  return loggedEvents(warn).map((row) => row['event']);
}

/** Give the seeded payment one v1 quote with a USDT offer on Polygon. */
async function v1Quote(h: V2Harness): Promise<void> {
  await h.store.transaction(async (tx) => {
    await tx.insertQuote(quoteRow());
    await tx.insertOffers([offerRow()]);
  });
}

/** `requestedAmount` of a payment without a figure in fiat. */
const BTC_PRICE = { asset: 'BTC', amount: '0.000021' };

/** Open the payment of a till charge that was typed in fiat. */
async function openFiat(h: V2Harness, amountText: string): Promise<void> {
  const charge = {
    id: uid(0x702),
    accountId: ACCOUNT_ID,
    amountSats: 2100,
    amountCurrency: 'PHP',
    amountText,
    status: 'pending',
    createdAt: new Date(T0),
    expiresAt: new Date(T0 + POS_CHARGE_TTL_MS),
    paidAt: null,
  } as PosCharge;
  await h.shop.deps.posStore.create(charge);
  await open(h, { posChargeId: charge.id });
}

/** A Spark proof row of the seeded payment. */
function sparkProof(over: Partial<ShopSparkProof> = {}): ShopSparkProof {
  return {
    id: uid(0x601),
    paymentId: PAYMENT_ID,
    quoteId: uid(0x602),
    transferId: TRANSFER,
    status: 'settling',
    reason: null,
    nextTryAt: null,
    giveUpAt: new Date(T0 + 900_000),
    resolvedAt: null,
    createdAt: new Date(T0),
    clientRef: null,
    transferExpiresAt: null,
    ...over,
  };
}

/** Move the seeded payment out of `open`. */
async function setStatus(h: V2Harness, status: 'accepted' | 'paid' | 'ended'): Promise<void> {
  await h.store.transaction((tx) => tx.updatePayment(PAYMENT_ID, {}, { status }));
}

describe('version, repeated keys, and error bodies', () => {
  it('selects v2 for exactly one exact value 2 only', () => {
    expect(isShopV2(query({ version: '2' }))).toBe(true);
    for (const version of ['1', '3', '02', '2.0', ' 2', '']) {
      expect(isShopV2(query({ version }))).toBe(false);
    }
    expect(isShopV2(query({ version: ['2', '2'] }))).toBe(false);
    expect(isShopV2(query({}))).toBe(false);
  });

  it('finds the first repeated key', () => {
    expect(repeatedShopV2Key(query({ a: ['1', '2'], b: ['1', '2'] }), ['b', 'a'])).toBe('b');
    expect(repeatedShopV2Key(query({ a: '1' }), ['b', 'a'])).toBeNull();
  });

  it('writes every code with its HTTP status and all fields of section 13.1', async () => {
    const statuses: Record<ShopV2Code, [number, string]> = {
      NO_PENDING_PAYMENT: [404, 'Not Found'],
      UNKNOWN_LINK: [404, 'Not Found'],
      QUOTE_EXPIRED: [404, 'Not Found'],
      PAYMENT_NOT_PENDING: [404, 'Not Found'],
      METHOD_UNAVAILABLE: [400, 'Bad Request'],
      INVALID_REQUEST: [400, 'Bad Request'],
      PROOF_REJECTED: [400, 'Bad Request'],
      PROOF_PENDING: [503, 'Service Unavailable'],
      TEMPORARILY_UNAVAILABLE: [503, 'Service Unavailable'],
      RATE_LIMITED: [503, 'Service Unavailable'],
      INTERNAL_ERROR: [500, 'Internal Server Error'],
    };
    for (const [code, [status, phrase]] of Object.entries(statuses)) {
      const answer = await read(shopV2Error(code as ShopV2Code));
      expect(answer).toEqual({
        status,
        body: {
          version: 2,
          status: 'ERROR',
          code,
          reason: expect.any(String),
          statusCode: status,
          message: answer.body['reason'],
          error: phrase,
        },
      });
    }
    const full = shopV2Error('RATE_LIMITED', { reason: 'Slow down', field: 'x', retryAfter: 7 });
    expect(full.headers.get('access-control-allow-origin')).toBe('*');
    expect((await read(full)).body).toMatchObject({
      reason: 'Slow down',
      message: 'Slow down',
      field: 'x',
      retryAfter: 7,
    });
  });
});

describe('scan', () => {
  it('answers the pay request of section 7.2, field by field', async () => {
    const h = v2Harness();
    await open(h);
    const evm = (method: string, available: boolean): unknown => ({
      method,
      available,
      proofKinds: ['tx', 'hex', 'userOp'],
      assets: available ? [{ asset: 'USDT' }, { asset: 'USDC' }] : [],
    });
    expect(await scan(h)).toEqual({
      status: 200,
      body: {
        version: 2,
        id: USER,
        tag: 'payRequest',
        callback: `${BASE}/lnurlp/cb/${USER}`,
        minSendable: 2_100_000,
        maxSendable: 2_100_000,
        metadata: METADATA,
        displayName: 'Corner Shop',
        standard: 'OpenCryptoPay',
        possibleStandards: ['OpenCryptoPay'],
        recipient: { name: 'Corner Shop' },
        quote: {
          id: expect.stringMatching(new RegExp(`^${PAYMENT_ID}\\.[0-9a-f-]{36}\\.[0-9a-f]{32}$`)),
          expiration: WINDOW_END,
          payment: PAYMENT_ID,
        },
        requestedAmount: { asset: 'BTC', amount: '0.000021' },
        methods: [
          {
            method: 'Lightning',
            available: true,
            proofKinds: [],
            assets: [{ asset: 'BTC', amount: '0.000021' }],
          },
          {
            method: 'Spark',
            available: true,
            proofKinds: ['tx'],
            assets: [{ asset: 'BTC', amount: '0.000021' }],
          },
          evm('Ethereum', true),
          evm('Arbitrum', false),
          evm('Optimism', false),
          evm('Polygon', true),
          evm('Base', false),
          evm('BinanceSmartChain', true),
        ],
      },
    });
  });

  it('names the figure typed at the till, and no amount in sats, for a price in fiat', async () => {
    const h = v2Harness();
    await openFiat(h, '12.00');
    const { status, body } = await scan(h);
    expect(status).toBe(200);
    expect(body['requestedAmount']).toEqual({ asset: 'PHP', amount: '12', typedAmount: '12.00' });
    expect(body).not.toHaveProperty('minSendable');
    expect(body).not.toHaveProperty('maxSendable');
    const methods = body['methods'] as { available: boolean; assets: Record<string, string>[] }[];
    expect(methods.slice(0, 2).map((row) => [row.available, row.assets])).toEqual([
      [true, [{ asset: 'BTC' }]],
      [true, [{ asset: 'BTC' }]],
    ]);
    expect(methods.flatMap((row) => row.assets).some((row) => 'amount' in row)).toBe(false);
  });

  it('keeps the typed figure next to the amount without trailing zeros', async () => {
    for (const [typedAmount, amount] of [
      ['10', '10'],
      ['0.50', '0.5'],
      ['100.00', '100'],
      ['7.25', '7.25'],
    ]) {
      const h = v2Harness();
      await openFiat(h, typedAmount!);
      expect((await scan(h)).body['requestedAmount']).toEqual({
        asset: 'PHP',
        amount,
        typedAmount,
      });
    }
  });

  it('names the typed figure in the details too, next to the binding amount', async () => {
    const h = v2Harness();
    await openFiat(h, '12.00');
    const requestedAmount = { asset: 'PHP', amount: '12', typedAmount: '12.00' };
    for (const answer of [
      await scan(h, { method: 'Lightning', asset: 'BTC' }),
      await callback(h, 'Lightning', 'BTC'),
      await callback(h, 'Spark', 'BTC'),
    ]) {
      expect(answer).toMatchObject({
        status: 200,
        body: { amount: '0.000021', requestedAmount },
      });
    }
    expect((await callback(h, 'Polygon', 'USDT')).body).toMatchObject({
      amount: '2.1',
      requestedAmount,
    });
  });

  it('makes no outside call: no LNURL server, Orchestra, RPC, or Spark read', async () => {
    const h = v2Harness();
    await open(h);
    await scan(h);
    await scan(h);
    expect(h.routes).not.toHaveBeenCalled();
    expect(h.quote).not.toHaveBeenCalled();
    expect(h.find).not.toHaveBeenCalled();
    expect(h.rpcCalls).toEqual([]);
    expect(h.verifyReads.calls).toBe(0);
    expect(h.readable).toHaveBeenCalledWith(WALLET_PUBKEY);
  });

  it('lists a method that cannot be paid with available false and no assets', async () => {
    const h = v2Harness({ config: false });
    await open(h);
    h.readable.mockResolvedValue(false);
    const { body } = await scan(h);
    const methods = body['methods'] as { method: string; available: boolean; assets: unknown[] }[];
    expect(methods).toHaveLength(8);
    expect(methods.filter((row) => row.available).map((row) => row.method)).toEqual(['Lightning']);
    expect(methods.slice(1).every((row) => row.assets.length === 0)).toBe(true);
  });

  it('does not offer Spark once the shop has another wallet, or when none is stored', async () => {
    const h = v2Harness();
    await open(h);
    const spark = (body: Record<string, unknown>): unknown =>
      (body['methods'] as { available: boolean }[])[1]!.available;
    expect(spark((await scan(h, {}, { ...SHOP, sparkPubkey: `03${'1'.repeat(64)}` })).body)).toBe(
      false,
    );
    const old = v2Harness();
    await open(old, { walletPubkey: null });
    expect(spark((await scan(old)).body)).toBe(false);
  });

  it('gives every answer its own quote id for the same payment', async () => {
    const h = v2Harness();
    await open(h);
    const ids = new Set<string>();
    for (let n = 0; n < 5; n += 1) {
      const { id, payment } = (await scan(h)).body['quote'] as { id: string; payment: string };
      expect(payment).toBe(PAYMENT_ID);
      ids.add(id);
    }
    expect(ids.size).toBe(5);
    // The key that signs them is in no answer.
    expect([...ids].join()).not.toContain(QUOTE_KEY);
    for (const quote of ids) {
      expect((await callback(h, 'Lightning', 'BTC', { quote })).status).toBe(200);
    }
  });

  it('serves a payment opened before the deployment without Lightning and gives it one quote key', async () => {
    const h = v2Harness();
    await open(h, { metadata: null, walletPubkey: null, v2QuoteKey: null });
    const [first, second] = await Promise.all([scan(h), scan(h)]);
    const { v2QuoteKey } = await stored(h);
    const quotes = [first, second].map(({ body }) => (body['quote'] as { id: string }).id);
    expect(quotes).toEqual(quotes.map((id) => scanQuote(id.split('.')[1]!, v2QuoteKey!)));
    expect(first.body).toMatchObject({
      metadata: '[["text/plain","Corner Shop"]]',
      quote: { expiration: WINDOW_END },
    });
    expect(first.body).not.toHaveProperty('minSendable');
    expect(first.body).not.toHaveProperty('maxSendable');
    expect((first.body['methods'] as unknown[])[0]).toEqual({
      method: 'Lightning',
      available: false,
      proofKinds: [],
      assets: [],
    });
    expect((await callback(h, 'Lightning', 'BTC', { quote: quotes[0]! })).body).toMatchObject({
      code: 'METHOD_UNAVAILABLE',
    });
  });

  it('keeps the quote key another container stored first', async () => {
    const h = v2Harness();
    await open(h, { v2QuoteKey: null });
    hookTx(h, 'lockPayment', async (tx, id: string) => {
      await tx.updatePayment(id, {}, { v2QuoteKey: uid(0x777) });
      return tx.lockPayment(id);
    });
    const { id } = (await scan(h)).body['quote'] as { id: string };
    expect(id).toBe(scanQuote(id.split('.')[1]!, uid(0x777)));
  });

  it('answers NO_PENDING_PAYMENT with the link fields', async () => {
    const h = v2Harness();
    const body = {
      version: 2,
      status: 'ERROR',
      code: 'NO_PENDING_PAYMENT',
      reason: 'No pending payment found',
      statusCode: 404,
      message: 'No pending payment found',
      error: 'Not Found',
      id: USER,
      displayName: 'Corner Shop',
      standard: 'OpenCryptoPay',
      possibleStandards: ['OpenCryptoPay'],
      recipient: { name: 'Corner Shop' },
    };
    expect(await scan(h)).toEqual({ status: 404, body });
    // A payment whose window passed, or that was paid, is not pending either.
    await open(h);
    h.clock.now = T0 + 300_000;
    expect(await scan(h)).toEqual({ status: 404, body });
  });

  it('answers NO_PENDING_PAYMENT for a username that never gets OpenCryptoPay', async () => {
    const h = v2Harness();
    await open(h);
    const answer = await read(await h.v2.scan(SHOP, 'cb', query({ version: '2' }), T0, CLIENT));
    expect(answer).toMatchObject({ status: 404, body: { code: 'NO_PENDING_PAYMENT', id: 'cb' } });
  });

  it('starts the creation of a pending till charge that has no payment, in the background', async () => {
    const h = v2Harness();
    const charge = {
      id: uid(0x701),
      accountId: ACCOUNT_ID,
      amountSats: 2100,
      status: 'pending',
      createdAt: new Date(T0),
      expiresAt: new Date(T0 + POS_CHARGE_TTL_MS),
      paidAt: null,
    } as PosCharge;
    await h.shop.deps.posStore.create(charge);
    const create = vi.spyOn(h.shop, 'createForCharge').mockRejectedValue(new Error('mint failed'));
    expect((await scan(h)).body).toMatchObject({ code: 'NO_PENDING_PAYMENT' });
    expect(create).toHaveBeenCalledWith(SHOP, USER, expect.objectContaining({ id: charge.id }), T0);
    // The charge's payment exists but ended: nothing is started again.
    create.mockClear();
    await open(h, { posChargeId: charge.id });
    await h.store.transaction((tx) =>
      tx.updatePayment(
        PAYMENT_ID,
        {},
        { status: 'ended', endReason: 'window', endedAt: new Date(T0) },
      ),
    );
    expect((await scan(h)).body).toMatchObject({ code: 'NO_PENDING_PAYMENT' });
    expect(create).not.toHaveBeenCalled();
  });

  it('is woken by the opening of a payment while it waits', async () => {
    vi.useFakeTimers();
    const h = v2Harness();
    const answer = scan(h, { timeout: '99' });
    await vi.advanceTimersByTimeAsync(9_999);
    await open(h);
    expect((await answer).status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.store.signal.size).toBe(0);
  });

  it('waits ten seconds at most, reads once more at the end, and gives its place back', async () => {
    vi.useFakeTimers();
    const h = v2Harness();
    const reads = vi.spyOn(h.store, 'transaction');
    const answer = scan(h, { timeout: '11' });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(reads).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await answer).body).toMatchObject({ code: 'NO_PENDING_PAYMENT' });
    expect(reads).toHaveBeenCalledTimes(2);
    const places = Array.from({ length: SHOP_MAX_WAITING_REQUESTS }, () =>
      h.shop.takeWaitingPlace(),
    );
    expect(places.every((place) => place !== null)).toBe(true);
    // No place is left: the scan answers at once.
    expect((await scan(h, { timeout: '5' })).status).toBe(404);
  });

  it('does not wait for an absent, unreadable, or repeated timeout', async () => {
    const h = v2Harness();
    for (const timeout of ['', 'x', '-1', '1.5', ['5', '5'], '0']) {
      expect((await scan(h, { timeout })).status).toBe(404);
    }
  });

  it('answers the simplified flow with the details, the name, and the metadata', async () => {
    const h = v2Harness();
    await open(h);
    const simple = await scan(h, { method: 'lightning', asset: 'btc' });
    const { body } = await callback(h, 'Lightning', 'BTC');
    expect(simple).toEqual({
      status: 200,
      body: {
        ...body,
        quote: expect.any(String),
        displayName: 'Corner Shop',
        metadata: METADATA,
      },
    });
    // The simplified flow has its own details; a repeat gets the same ones.
    expect(simple.body['quote']).not.toBe(body['quote']);
    expect(await scan(h, { method: 'Lightning', asset: 'BTC' })).toEqual(simple);
    expect((await scan(h, { method: 'Lightning' })).body).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'asset',
    });
    expect((await scan(h, { asset: 'BTC' })).body).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'method',
    });
  });

  it('checks the parameters of the simplified flow before it waits or finds nothing pending', async () => {
    const h = v2Harness();
    const opened = vi.spyOn(h.store, 'transaction');
    expect(await scan(h, { method: 'Lightning', timeout: '10' })).toMatchObject({
      status: 400,
      body: { code: 'INVALID_REQUEST', field: 'asset' },
    });
    expect(opened).not.toHaveBeenCalled();
    expect(await scan(h, { method: 'Lightning', asset: 'BTC' })).toMatchObject({
      status: 404,
      body: { code: 'NO_PENDING_PAYMENT', standard: 'OpenCryptoPay' },
    });
  });
});

describe('callback', () => {
  it('checks malformed and repeated parameters before the quote', async () => {
    const h = v2Harness();
    await open(h);
    const cases: [Record<string, string | string[]>, string][] = [
      [{ quote: '' }, 'quote'],
      [{ quote: [SCAN_QUOTE, SCAN_QUOTE] }, 'quote'],
      [{ method: '' }, 'method'],
      [{ method: ['Spark', 'Spark'] }, 'method'],
      [{ asset: [] }, 'asset'],
      [{ asset: ['BTC', 'USDT'] }, 'asset'],
      [{ payerdata: ['{}', '{}'] }, 'payerdata'],
    ];
    for (const [values, field] of cases) {
      expect(await callback(h, 'Lightning', 'BTC', values)).toMatchObject({
        status: 400,
        body: { code: 'INVALID_REQUEST', field },
      });
    }
    // Unknown parameters and payer data nobody asked for are ignored.
    expect((await callback(h, 'Lightning', 'BTC', { payerdata: '{}', foo: 'bar' })).status).toBe(
      200,
    );
  });

  it('answers QUOTE_EXPIRED for an unknown, foreign, v1, or lapsed quote, before the method', async () => {
    const h = v2Harness();
    await open(h);
    await v1Quote(h);
    const expired = { status: 404, body: { code: 'QUOTE_EXPIRED' } };
    expect(await callback(h, 'Nope', 'BTC', { quote: 'x' })).toMatchObject(expired);
    for (const quote of [
      uid(9),
      QUOTE_ID,
      PAYMENT_ID,
      `${PAYMENT_ID}.${uid(8)}`,
      // Never issued: another scan part, another code, another key.
      SCAN_QUOTE.replace(uid(0x5a1), uid(8)),
      `${SCAN_QUOTE.slice(0, -32)}${'0'.repeat(32)}`,
      scanQuote(uid(0x5a1), uid(8)),
      SCAN_QUOTE.toUpperCase(),
      `${SCAN_QUOTE}.${uid(8)}`,
      scanQuote(uid(0x5a1), QUOTE_KEY, uid(9)),
    ]) {
      expect(await callback(h, 'Lightning', 'BTC', { quote })).toMatchObject(expired);
    }
    expect(
      await callback(h, 'Lightning', 'BTC', {}, { ...SHOP, id: OTHER_ACCOUNT_ID }),
    ).toMatchObject(expired);
    h.clock.now = T0 + 300_000;
    expect(await callback(h, 'Lightning', 'BTC')).toMatchObject(expired);
  });

  it('issues nothing for a payment that never had a v2 scan', async () => {
    const h = v2Harness();
    await open(h, { v2QuoteKey: null });
    expect(await callback(h, 'Lightning', 'BTC')).toMatchObject({
      status: 404,
      body: { code: 'QUOTE_EXPIRED' },
    });
  });

  it('answers PAYMENT_NOT_PENDING once accepted, paid, or ended, also for unknown methods and repeats', async () => {
    for (const status of ['accepted', 'paid', 'ended'] as const) {
      const h = v2Harness();
      await open(h);
      expect((await callback(h, 'Lightning', 'BTC')).status).toBe(200);
      await setStatus(h, status);
      for (const method of ['Lightning', 'Nope']) {
        expect(await callback(h, method, 'BTC')).toMatchObject({
          status: 404,
          body: { code: 'PAYMENT_NOT_PENDING' },
        });
      }
    }
  });

  it('answers METHOD_UNAVAILABLE for a pair it never offers or cannot serve now', async () => {
    const h = v2Harness();
    await open(h);
    h.readable.mockResolvedValue(false);
    for (const [method, asset] of [
      ['Nope', 'BTC'],
      ['Lightning', 'USDT'],
      ['Polygon', 'BTC'],
      ['Arbitrum', 'USDT'],
      ['Spark', 'BTC'],
    ]) {
      expect(await callback(h, method!, asset!)).toMatchObject({
        status: 400,
        body: { code: 'METHOD_UNAVAILABLE' },
      });
    }
    expect(h.quote).not.toHaveBeenCalled();
  });

  it('gives the BOLT11 for Lightning, valid until the window or the invoice ends', async () => {
    const h = v2Harness();
    const row = await open(h);
    const answer = await callback(h, 'LIGHTNING', 'btc');
    expect(answer).toEqual({
      status: 200,
      body: {
        version: 2,
        quote: expect.any(String),
        method: 'Lightning',
        asset: 'BTC',
        amount: '0.000021',
        minFee: 0,
        expiryDate: WINDOW_END,
        pr: row.bolt11,
        proof: null,
        statusUrl: `${BASE}/lnurlp/status/${PAYMENT_ID}`,
        requestedAmount: BTC_PRICE,
      },
    });
    const short = v2Harness();
    await open(short, { bolt11ExpiresAt: new Date(T0 + 60_000) });
    expect((await callback(short, 'Lightning', 'BTC')).body['expiryDate']).toBe(
      new Date(T0 + 60_000).toISOString(),
    );
  });

  it('gives the Spark address of the payment wallet for Spark', async () => {
    const h = v2Harness();
    await open(h);
    expect(await callback(h, 'spark', 'BTC')).toEqual({
      status: 200,
      body: {
        version: 2,
        quote: expect.any(String),
        method: 'Spark',
        asset: 'BTC',
        amount: '0.000021',
        minFee: 0,
        expiryDate: WINDOW_END,
        uri: `spark:${encodeSparkAddress(WALLET_PUBKEY)}?amount=0.000021`,
        proof: { url: `${BASE}/lnurlp/tx/${USER}`, accepts: ['tx'] },
        statusUrl: `${BASE}/lnurlp/status/${PAYMENT_ID}`,
        hint: expect.any(String),
        requestedAmount: BTC_PRICE,
      },
    });
    // The wallet changed since: the stored details are not handed out again.
    expect(
      await callback(h, 'Spark', 'BTC', {}, { ...SHOP, sparkPubkey: `03${'1'.repeat(64)}` }),
    ).toMatchObject({ body: { code: 'METHOD_UNAVAILABLE' } });
    expect(h.quote).not.toHaveBeenCalled();
  });

  it('stops offering and repeating Spark when the viewer grant ends, and goes on after a new one', async () => {
    const h = v2Harness();
    await open(h);
    const first = await callback(h, 'Spark', 'BTC');
    expect(first.status).toBe(200);
    h.readable.mockResolvedValue(false);
    const { body } = await scan(h);
    expect((body['methods'] as unknown[])[1]).toEqual({
      method: 'Spark',
      available: false,
      proofKinds: ['tx'],
      assets: [],
    });
    expect(await callback(h, 'Spark', 'BTC')).toMatchObject({
      status: 400,
      body: { code: 'METHOD_UNAVAILABLE' },
    });
    expect((await callback(h, 'Lightning', 'BTC')).status).toBe(200);
    h.readable.mockResolvedValue(true);
    expect(await callback(h, 'Spark', 'BTC')).toEqual(first);
  });

  for (const row of SHOP_METHODS) {
    for (const asset of SHOP_ASSETS) {
      it(`requests one Orchestra quote for ${row.method} ${asset} and no other pair`, async () => {
        const h = v2Harness();
        (h.shop.deps.config!.evmRpc as Map<number, string>).set(
          row.chainId,
          'https://rpc.any.test',
        );
        const payment = await open(h);
        const { status, body } = await callback(h, row.method, asset);
        expect(status).toBe(200);
        expect(h.quote).toHaveBeenCalledTimes(1);
        expect(h.quote.mock.calls[0]![0]).toEqual({
          sourceChain: row.sourceChain,
          sourceAsset: asset,
          amountSats: 2100,
          bolt11: payment.bolt11,
          tag: PAYMENT_ID,
          refundAddress: h.shop.deps.config!.refundAddress,
        });
        const [details] = await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID));
        const [offer] = await h.store.transaction((tx) => tx.offersOf(details!.id));
        expect(offer!.amountIn).toBe(row.decimals === 18 ? '2100000000000000000' : '2100000');
        expect(body).toEqual({
          version: 2,
          quote: details!.id,
          method: row.method,
          asset,
          amount: '2.1',
          minFee: Number(recommendedMinFee(1_000_000_000n, row.chainId)),
          expiryDate: new Date(T0 + 90_000).toISOString(),
          uri: `ethereum:${row.contracts[asset]}@${row.chainId}/transfer?address=${offer!.depositAddress}&uint256=${offer!.amountIn}`,
          proof: { url: `${BASE}/lnurlp/tx/${USER}`, accepts: ['tx', 'hex', 'userOp'] },
          statusUrl: `${BASE}/lnurlp/status/${PAYMENT_ID}`,
          hint: expect.any(String),
          requestedAmount: BTC_PRICE,
        });
      });
    }
  }

  it('ends EVM details with the window when that comes first', async () => {
    const h = v2Harness();
    await open(h, { windowEndsAt: new Date(T0 + 80_000) });
    expect((await callback(h, 'Polygon', 'USDT')).body['expiryDate']).toBe(
      new Date(T0 + 80_000).toISOString(),
    );
  });

  it('repeats the stored details until they expire, then issues new ones', async () => {
    const h = v2Harness();
    await open(h);
    const first = await callback(h, 'Polygon', 'USDT');
    h.clock.now = T0 + 89_999;
    expect(await callback(h, 'polygon', 'usdt')).toEqual(first);
    expect(h.quote).toHaveBeenCalledTimes(1);
    h.clock.now = T0 + 90_000;
    const second = await callback(h, 'Polygon', 'USDT');
    expect(second.status).toBe(200);
    expect(second.body['quote']).not.toBe(first.body['quote']);
    expect(second.body['uri']).not.toBe(first.body['uri']);
    const details = await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID));
    expect(details.map((row) => row.closedAt)).toEqual([new Date(T0 + 90_000), null]);
    // v1 never sees them.
    expect(await h.store.transaction((tx) => tx.quotesOf(PAYMENT_ID))).toEqual([]);
  });

  it('gives two scans their own details and deposit addresses, and neither ends the other', async () => {
    const h = v2Harness();
    await open(h);
    const first = await callback(h, 'Polygon', 'USDT');
    const second = await callback(h, 'Polygon', 'USDT', { quote: OTHER_SCAN_QUOTE });
    expect(second.status).toBe(200);
    expect(second.body['quote']).not.toBe(first.body['quote']);
    expect(second.body['uri']).not.toBe(first.body['uri']);
    expect(await callback(h, 'Polygon', 'USDT')).toEqual(first);
    // Expired details are replaced only within their own scan.
    h.clock.now = T0 + 90_000;
    await callback(h, 'Polygon', 'USDT');
    const details = await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID));
    expect(details.map((row) => row.closedAt)).toEqual([new Date(T0 + 90_000), null, null]);
  });

  it('keeps the order watch time of a payment that is already followed', async () => {
    const h = v2Harness();
    await open(h);
    await callback(h, 'Polygon', 'USDT');
    const watch = new Date(T0 + SHOP_HISTORY_INTERVAL_MS);
    expect((await stored(h)).nextHistoryAt).toEqual(watch);
    h.clock.now = T0 + 5_000;
    await callback(h, 'Polygon', 'USDC');
    expect((await stored(h)).nextHistoryAt).toEqual(watch);
  });

  it('joins two callbacks for one pair in one container', async () => {
    const h = v2Harness();
    await open(h);
    const [a, b] = await Promise.all([
      callback(h, 'Polygon', 'USDT'),
      callback(h, 'Polygon', 'USDT'),
    ]);
    expect(a).toEqual(b);
    expect(h.quote).toHaveBeenCalledTimes(1);
  });

  it('stores one set of details for two callbacks in two containers', async () => {
    const h = v2Harness();
    await open(h);
    const other = { ...h, v2: new ShopPaymentsV2(h.shop, h.v2.spark, h.debts) };
    const [a, b] = await Promise.all([
      callback(h, 'Polygon', 'USDT'),
      callback(other, 'Polygon', 'USDT'),
    ]);
    expect(a.status).toBe(200);
    expect(a).toEqual(b);
    expect(h.quote).toHaveBeenCalledTimes(2);
    expect(await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID))).toHaveLength(1);
  });

  it('answers METHOD_UNAVAILABLE when the route list, the quote, or an offer check fails', async () => {
    const unavailable = { status: 400, body: { code: 'METHOD_UNAVAILABLE' } };
    const routes = v2Harness();
    await open(routes);
    routes.routes.mockResolvedValueOnce({ ok: false });
    expect(await callback(routes, 'Polygon', 'USDT')).toMatchObject(unavailable);
    routes.routes.mockResolvedValueOnce({ ok: true, assets: [], validForMs: 1 });
    expect(await callback(routes, 'Polygon', 'USDT')).toMatchObject(unavailable);

    const quote = v2Harness();
    await open(quote);
    quote.quote.mockResolvedValueOnce({ ok: false, reason: 'http', sent: true });
    expect(await callback(quote, 'Polygon', 'USDT')).toMatchObject(unavailable);
    quote.quote.mockImplementationOnce(async (request) => ({
      ok: true,
      quote: orchestraQuote(request, 99, T0, { targetAmountOut: '2099' }),
    }));
    expect(await callback(quote, 'Polygon', 'USDT')).toMatchObject(unavailable);
    expect(await quote.store.transaction((tx) => tx.detailsOf(PAYMENT_ID))).toEqual([]);
    // Nothing was stored, so the next try gets details.
    expect((await callback(quote, 'Polygon', 'USDT')).status).toBe(200);
  });

  it('issues nothing for a deposit address another offer holds', async () => {
    const h = v2Harness();
    await open(h);
    await callback(h, 'Polygon', 'USDT');
    h.quote.mockImplementationOnce(async (request) => ({
      ok: true,
      quote: orchestraQuote(request, 1, T0),
    }));
    expect((await callback(h, 'Polygon', 'USDC')).body).toMatchObject({
      code: 'METHOD_UNAVAILABLE',
    });
    expect(events()).toContain('shop.alert.shared_deposit_address');
    expect(await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID))).toHaveLength(1);
  });

  it('lets a store failure through to the route', async () => {
    const h = v2Harness();
    await open(h);
    hookTx(h, 'insertOffers', () => Promise.reject(new Error('db down')));
    await expect(callback(h, 'Polygon', 'USDT')).rejects.toThrow('db down');
  });

  it('answers PAYMENT_NOT_PENDING when less than 30 s of the window are left', async () => {
    const h = v2Harness();
    await open(h);
    h.clock.now = T0 + 270_001;
    expect((await callback(h, 'Lightning', 'BTC')).body).toMatchObject({
      code: 'PAYMENT_NOT_PENDING',
    });
    h.clock.now = T0 + 268_000;
    h.quote.mockImplementationOnce(async (request) => {
      h.clock.now = T0 + 270_001;
      return { ok: true, quote: orchestraQuote(request, 50, h.clock.now) };
    });
    expect((await callback(h, 'Polygon', 'USDT')).body).toMatchObject({
      code: 'PAYMENT_NOT_PENDING',
    });
  });

  it('answers METHOD_UNAVAILABLE when less than 30 s of the Orchestra quote are left', async () => {
    const h = v2Harness();
    await open(h);
    hookTx(h, 'lockPayment', (tx, id: string) => {
      h.clock.now = T0 + 60_001;
      return tx.lockPayment(id);
    });
    expect((await callback(h, 'Polygon', 'USDT')).body).toMatchObject({
      code: 'METHOD_UNAVAILABLE',
    });
  });

  it('answers PAYMENT_NOT_PENDING when the payment was paid while the quote was requested', async () => {
    const h = v2Harness();
    await open(h);
    h.quote.mockImplementationOnce(async (request) => {
      await setStatus(h, 'paid');
      return { ok: true, quote: orchestraQuote(request, 50, h.clock.now) };
    });
    expect((await callback(h, 'Polygon', 'USDT')).body).toMatchObject({
      code: 'PAYMENT_NOT_PENDING',
    });
    expect(await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID))).toEqual([]);
  });

  const LIMITED = { status: 503, body: { code: 'RATE_LIMITED', retryAfter: 300 } };
  const quoteOf = (n: number): { quote: string } => ({ quote: scanQuote(uid(0x2000 + n)) });

  it('limits the EVM details of one client, not its repeats, other methods, or other clients', async () => {
    const h = v2Harness();
    await open(h);
    const { client } = SHOP_V2_MAX_DETAILS.evm;
    for (let n = 0; n < client; n += 1) {
      expect((await callback(h, 'Polygon', 'USDT', quoteOf(n))).status).toBe(200);
    }
    const last = await callback(h, 'Polygon', 'USDT', quoteOf(client - 1));
    expect(last.status).toBe(200);
    expect(await callback(h, 'Polygon', 'USDC', quoteOf(client))).toMatchObject(LIMITED);
    // The refused callback never reached Orchestra.
    expect(h.quote).toHaveBeenCalledTimes(client);
    expect((await callback(h, 'Lightning', 'BTC')).status).toBe(200);
    expect((await callback(h, 'Spark', 'BTC')).status).toBe(200);
    expect((await callback(h, 'Polygon', 'USDC', {}, SHOP, OTHER_CLIENT)).status).toBe(200);
    const rows = await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID));
    expect(new Set(rows.map((row) => row.clientRef)).size).toBe(2);
    expect(JSON.stringify(rows)).not.toContain(CLIENT);
  });

  it('counts used-up details, so a rejected proof gives no place back', async () => {
    const h = v2Harness();
    await open(h);
    for (let n = 0; n < SHOP_V2_MAX_DETAILS.evm.client; n += 1) {
      const { status, body } = await callback(h, 'Polygon', 'USDT');
      expect(status).toBe(200);
      await h.store.transaction((tx) => tx.closeDetails(String(body['quote']), T0));
    }
    expect(await callback(h, 'Polygon', 'USDT')).toMatchObject(LIMITED);
  });

  it('limits the EVM details of one payment over all clients', async () => {
    const h = v2Harness();
    await open(h);
    const { client, total } = SHOP_V2_MAX_DETAILS.evm;
    const asked = (n: number): Promise<V2Answer> =>
      callback(h, 'Polygon', 'USDT', quoteOf(n), SHOP, `ip:${Math.floor(n / client)}`);
    for (let n = 0; n < total; n += 1) {
      expect((await asked(n)).status).toBe(200);
    }
    expect(await asked(total)).toMatchObject(LIMITED);
    expect(h.quote).toHaveBeenCalledTimes(total);
  });

  it('limits the Lightning and Spark details of one client over all scans', async () => {
    const h = v2Harness();
    await open(h);
    for (let n = 0; n < SHOP_V2_MAX_DETAILS.local.client; n += 1) {
      const method = n % 2 === 0 ? 'Lightning' : 'Spark';
      expect((await callback(h, method, 'BTC', quoteOf(n))).status).toBe(200);
    }
    expect(await callback(h, 'Lightning', 'BTC')).toMatchObject(LIMITED);
    expect((await callback(h, 'Lightning', 'BTC', quoteOf(0))).status).toBe(200);
    expect((await callback(h, 'Polygon', 'USDT')).status).toBe(200);
    expect((await callback(h, 'Lightning', 'BTC', {}, SHOP, OTHER_CLIENT)).status).toBe(200);
  });

  it('keeps the limit for parallel callbacks of one client, and frees the place of a failed one', async () => {
    const h = v2Harness();
    await open(h);
    const { client } = SHOP_V2_MAX_DETAILS.evm;
    h.quote.mockResolvedValueOnce({ ok: false, reason: 'http', sent: true });
    expect((await callback(h, 'Polygon', 'USDT')).body).toMatchObject({
      code: 'METHOD_UNAVAILABLE',
    });
    h.quote.mockClear();
    const answers = await Promise.all(
      Array.from({ length: client + 4 }, (_, n) => callback(h, 'Polygon', 'USDT', quoteOf(n))),
    );
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(client);
    expect(answers.filter((answer) => answer.status === 503)).toHaveLength(4);
    expect(h.quote).toHaveBeenCalledTimes(client);
  });

  it('checks the limit again under the lock for a callback in another container', async () => {
    const h = v2Harness();
    await open(h);
    const other = { ...h, v2: new ShopPaymentsV2(h.shop, h.v2.spark, h.debts) };
    for (let n = 1; n < SHOP_V2_MAX_DETAILS.evm.client; n += 1) {
      expect((await callback(h, 'Polygon', 'USDT', quoteOf(n))).status).toBe(200);
    }
    const answers = await Promise.all([
      callback(h, 'Polygon', 'USDT', quoteOf(100)),
      callback(other, 'Polygon', 'USDT', quoteOf(101)),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 503]);
    expect(answers.find((answer) => answer.status === 503)).toMatchObject(LIMITED);
    expect(await h.store.transaction((tx) => tx.detailsOf(PAYMENT_ID))).toHaveLength(
      SHOP_V2_MAX_DETAILS.evm.client,
    );
  });

  it('hands out no details, new or repeated, while another payment is being confirmed', async () => {
    const h = v2Harness();
    await open(h);
    expect((await callback(h, 'Lightning', 'BTC')).status).toBe(200);
    await h.store.transaction((tx) => tx.insertSparkProof(sparkProof()));
    for (const [method, asset] of [
      ['Lightning', 'BTC'],
      ['Polygon', 'USDT'],
      ['Nope', 'BTC'],
    ]) {
      expect(await callback(h, method!, asset!)).toMatchObject({
        status: 503,
        body: { code: 'TEMPORARILY_UNAVAILABLE', retryAfter: 5 },
      });
    }
  });
});

describe('paymentSeen', () => {
  it('counts a verified transfer in bounds without a final loss, a signed transaction, and a settling Spark transfer', async () => {
    const h = v2Harness();
    await open(h);
    await v1Quote(h);
    const seen = (): Promise<boolean> => h.store.transaction((tx) => paymentSeen(tx, PAYMENT_ID));
    await h.store.transaction((tx) =>
      tx.insertSparkProof(sparkProof({ id: uid(0x611), status: 'reported' })),
    );
    let n = 0;
    const add = (over: Parameters<typeof proofRow>[0]): Promise<boolean> => {
      n += 1;
      return h.store.transaction((tx) =>
        tx.insertProof(
          proofRow({
            id: uid(0x620 + n),
            txHash: txHash(`c${n}`),
            idempotencyKey: uid(0x640 + n),
            ...over,
          }),
        ),
      );
    };
    await add({ logIndex: null, source: 'detected' });
    await add({
      logIndex: null,
      source: 'hex',
      rawHex: 'ab',
      result: 'refused',
      refusal: 'hex_rejected',
    });
    await add({ result: 'refunded', providerOrder: 'o1' });
    await add({ result: 'failed', providerOrder: 'o2' });
    await add({ result: 'refused', refusal: 'mismatch' });
    await add({ result: 'late' });
    await add({ transferAmount: '1' });
    await add({ offerId: uid(0x999) });
    expect(await seen()).toBe(false);
    await add({ offerId: OFFER_USDT });
    expect(await seen()).toBe(true);
    // The api broadcast it: seen before any block has it.
    const sent = v2Harness();
    await open(sent);
    await v1Quote(sent);
    await sent.store.transaction((tx) =>
      tx.insertProof(proofRow({ logIndex: null, source: 'hex', rawHex: 'ab' })),
    );
    expect(await sent.store.transaction((tx) => paymentSeen(tx, PAYMENT_ID))).toBe(true);
  });
});

describe('status', () => {
  const status = async (
    h: V2Harness,
    values: Record<string, string | string[]> = {},
    id: string = PAYMENT_ID,
  ): Promise<unknown> => read(await h.v2.status(id, query(values)));

  it('answers the four statuses at once', async () => {
    const h = v2Harness();
    await open(h);
    expect(await status(h)).toEqual({ status: 200, body: { version: 2, status: 'Pending' } });
    // Accepted: Orchestra has the deposit, the shop not yet its sats.
    await setStatus(h, 'accepted');
    expect(await status(h)).toMatchObject({ body: { status: 'Pending' } });
    await setStatus(h, 'paid');
    expect(await status(h, { wait: '25' })).toMatchObject({ body: { status: 'Completed' } });
    for (const [endReason, text] of [
      ['cancelled', 'Cancelled'],
      ['window', 'Expired'],
    ] as const) {
      await h.store.transaction((tx) =>
        tx.updatePayment(
          PAYMENT_ID,
          {},
          { status: 'ended', endReason, endedAt: new Date(T0), closedAt: new Date(T0) },
        ),
      );
      expect(await status(h, { wait: '25' })).toMatchObject({ body: { status: text } });
    }
  });

  it('refuses a malformed wait and does not know a foreign id', async () => {
    const h = v2Harness();
    await open(h);
    for (const wait of ['-1', '1.5', '', 'x', ['1', '1']]) {
      expect(await status(h, { wait })).toMatchObject({
        status: 400,
        body: { code: 'INVALID_REQUEST', field: 'wait' },
      });
    }
    for (const id of ['x', uid(9)]) {
      expect(await status(h, { wait: '25' }, id)).toMatchObject({
        status: 404,
        body: { code: 'UNKNOWN_LINK' },
      });
    }
  });

  it('is woken by the commit of the payment change, not by a later read', async () => {
    vi.useFakeTimers();
    const h = v2Harness();
    const payment = await open(h);
    const answer = status(h, { wait: '25' });
    await vi.advanceTimersByTimeAsync(1_000);
    // A change that leaves the payment pending keeps the request held.
    await h.store.transaction((tx) => tx.updatePayment(PAYMENT_ID, {}, { replacements: 1 }));
    await vi.advanceTimersByTimeAsync(1_000);
    await h.store.transaction((tx) =>
      markPaymentPaid(tx, payment, T0 + 2_000, { before: null, marked: false }),
    );
    expect(await answer).toEqual({ status: 200, body: { version: 2, status: 'Completed' } });
    expect(vi.getTimerCount()).toBe(0);
    expect(h.store.signal.size).toBe(0);
  });

  it.each(['25', '26', '9999'])('answers Pending after 25 s for wait=%s', async (wait) => {
    vi.useFakeTimers();
    const h = v2Harness();
    await open(h);
    const reads = vi.spyOn(h.store, 'transaction');
    const answer = status(h, { wait });
    await vi.advanceTimersByTimeAsync(24_999);
    // The payment, its Spark proofs, and the one settlement read with its result.
    expect(reads).toHaveBeenCalledTimes(4);
    expect(h.verifyReads.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await answer).toEqual({ status: 200, body: { version: 2, status: 'Pending' } });
    expect(reads).toHaveBeenCalledTimes(5);
  });

  it.each(['0', '25'])(
    'completes at once for wait=%s when the notice of the settled invoice was lost',
    async (wait) => {
      vi.useFakeTimers();
      const h = v2Harness();
      await open(h);
      h.verify.set(PAYMENT_HASH, 'settled');
      // No timer moves here: neither the duty nor the end of the hold is needed.
      expect(await status(h, { wait })).toMatchObject({ body: { status: 'Completed' } });
      expect(await stored(h)).toMatchObject({ status: 'paid', paidBy: 'lightning' });
      // The lost notice is still reported as a defect.
      h.shop.reportMissedNotices(h.clock.now + SHOP_NOTICE_GRACE_MS);
      expect(events()).toContain('shop.defect.notice_missed');
    },
  );
});
