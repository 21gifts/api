import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '@/server';
import { InMemoryAuthStore } from '@/lib/auth/store';
import { InMemoryPosStore, type PosStore } from '@/lib/pos-store';
import { Hono } from 'hono';
import { payRoutes } from '@/routes/pay';
import { decodeBolt11 } from '@/lib/bolt11';
import type { PosCharge } from '@/lib/pos-charge';
import { ShopPayments, type ShopCreation } from '@/lib/shop-payment';
import type { OrchestraClient, OrchestraRoutesResult } from '@/lib/orchestra';
import { InMemoryFxSpotStore } from '@/lib/fx-spot-store';
import { InMemoryShopPaymentStore, type ShopPayment } from '@/lib/shop-payment-store';
import { encodeSparkInvoice, uuidV7 } from '@/lib/spark-invoice';
import { InMemorySparkInvoiceStore, type SparkInvoiceStore } from '@/lib/spark-invoice-store';
import { SPARK_INVOICE_WINDOW_MS } from '@/lib/spark-worker';
import {
  LNURL_SERVER,
  WALLET_PUBKEY,
  allInternal,
  createWalletAccount,
  walletLnurlFetch,
  type SeenRequest,
} from '@/__tests__/helpers/wallet-lnurl';

const ADA_ID = '00000000-0000-4000-8000-000000000001';
const WIDE_MAX_SENDABLE = 100_000_000_000;
/** Public callback; the api fetches it from the LNURL server. */
const CALLBACK = `${LNURL_SERVER.publicBaseUrl}/lnurlp/ada/invoice`;
/** Internal LNURL server URL of `ada@example.test`'s payRequest. */
const WELL_KNOWN_URL = `${LNURL_SERVER.baseUrl}/.well-known/lnurlp/ada`;
/** Internal LNURL server URL the public callback is fetched from. */
const INTERNAL_CALLBACK = `${LNURL_SERVER.baseUrl}/lnurlp/ada/invoice`;
/** Env that resolves the LNURL server. */
const LNURL_ENV = {
  LNURL_SERVER_URL: LNURL_SERVER.baseUrl,
  PUBLIC_BASE_URL: LNURL_SERVER.publicBaseUrl,
};
/** BOLT11 for 2500 uBTC = 250_000 sats = 250_000_000 msat. */
const PR =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';
const PR_SATS = 250_000;

function createAccount(
  overrides: {
    name?: string | null;
  } = {},
) {
  return {
    id: ADA_ID,
    linkingKey: null,
    role: 'basis' as const,
    name: overrides.name === undefined ? 'Ada' : overrides.name,
    username: 'ada',
    walletRequired: true,
    forumLawsDismissed: false,
    location: null,
    viewKey: 'cd'.repeat(32),
    createdAt: 1,
    rulesAgreedAt: null,
  };
}

function metadataResponse(
  minSendable: number,
  maxSendable: number,
  commentAllowed?: number,
): Response {
  return new Response(
    JSON.stringify({
      callback: CALLBACK,
      minSendable,
      maxSendable,
      ...(commentAllowed === undefined ? {} : { commentAllowed }),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function invoiceResponse(): Response {
  return new Response(JSON.stringify({ pr: PR }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function seededApp(
  overrides: {
    name?: string | null;
    /** `false` leaves the wallet unverified (the member cannot receive). */
    wallet?: boolean;
    minSendable?: number;
    maxSendable?: number;
    fetchImpl?: (input: string | URL | Request) => Promise<Response>;
    throwOnLookup?: boolean;
    posStore?: PosStore;
    now?: () => number;
    env?: Record<string, string>;
  } = {},
) {
  const authStore = new InMemoryAuthStore();
  if (overrides.throwOnLookup === true) {
    authStore.getAccountByUsername = async () => {
      throw new Error('db');
    };
  } else {
    await authStore.createAccount(createAccount(overrides));
    if (overrides.wallet !== false) {
      await authStore.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
      await authStore.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    }
  }
  const minSendable = overrides.minSendable ?? 1000;
  const maxSendable = overrides.maxSendable ?? WIDE_MAX_SENDABLE;
  const urls: string[] = [];
  const fetchImpl =
    overrides.fetchImpl ??
    (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/.well-known/lnurlp/')) {
        return metadataResponse(minSendable, maxSendable);
      }
      return invoiceResponse();
    });
  const appOpts: {
    authStore: InMemoryAuthStore;
    fetchImpl: (input: string | URL | Request) => Promise<Response>;
    posStore?: PosStore;
    now?: () => number;
    env: Record<string, string | undefined>;
  } = {
    authStore,
    fetchImpl,
    env: { ...process.env, ...LNURL_ENV, ...(overrides.env ?? {}) },
  };
  if (overrides.posStore !== undefined) {
    appOpts.posStore = overrides.posStore;
  }
  if (overrides.now !== undefined) {
    appOpts.now = overrides.now;
  }
  return { app: createApp(appOpts), urls };
}

describe('GET /pay/:username', () => {
  it('returns name and satoshi bounds from the verified wallet', async () => {
    const { app, urls } = await seededApp();
    const res = await app.request('/pay/Ada');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      name: 'Ada',
      username: 'ada',
      minSats: 1,
      maxSats: 100000000,
      charge: null,
    });
    expect(Object.keys(body).sort()).toEqual(['charge', 'maxSats', 'minSats', 'name', 'username']);
    expect(urls[0]).toBe(WELL_KNOWN_URL);
    expect(urls.every((url) => url.startsWith(`${LNURL_SERVER.baseUrl}/`))).toBe(true);
  });

  it('trims the display name', async () => {
    const { app } = await seededApp({ name: '  Ada  ' });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: 'Ada',
      username: 'ada',
      minSats: 1,
      maxSats: 100000000,
      charge: null,
    });
  });

  it('uses the username when name is null', async () => {
    const { app } = await seededApp({ name: null });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: 'ada',
      username: 'ada',
      minSats: 1,
      maxSats: 100000000,
      charge: null,
    });
  });

  it('uses the username when name is blank', async () => {
    const { app } = await seededApp({ name: '   ' });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: 'ada',
      username: 'ada',
      minSats: 1,
      maxSats: 100000000,
      charge: null,
    });
  });

  it('returns 404 for an invalid username', async () => {
    const app = createApp({ authStore: new InMemoryAuthStore() });
    const res = await app.request('/pay/_');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 when the account is unknown', async () => {
    const app = createApp({ authStore: new InMemoryAuthStore() });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 without a verified wallet and never fetches', async () => {
    let called = false;
    const { app } = await seededApp({
      wallet: false,
      fetchImpl: async () => {
        called = true;
        return metadataResponse(1000, WIDE_MAX_SENDABLE);
      },
    });
    expect((await app.request('/pay/ada')).status).toBe(404);
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: PR_SATS }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(called).toBe(false);
  });

  it('returns 502 when fetchImpl throws', async () => {
    const { app } = await seededApp({
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('returns 502 when getAccountByUsername throws', async () => {
    const { app } = await seededApp({ throwOnLookup: true });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('returns 502 when maxSats is below minSats', async () => {
    const { app } = await seededApp({ minSendable: 1500, maxSendable: 1999 });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('pins minSats and maxSats to an unexpired pending charge', async () => {
    const nowMs = 1_700_000_000_000;
    const now = (): number => nowMs;
    const expiresAt = new Date(nowMs + 60_000);
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id: '11111111-1111-4111-8111-111111111111',
      accountId: ADA_ID,
      amountSats: 21,
      status: 'pending',
      createdAt: new Date(nowMs),
      expiresAt,
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    });
    const { app } = await seededApp({ posStore, now });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      name: 'Ada',
      username: 'ada',
      minSats: 21,
      maxSats: 21,
      charge: {
        id: '11111111-1111-4111-8111-111111111111',
        amountSats: 21,
        expiresAt: expiresAt.toISOString(),
        amountCurrency: null,
        amount: null,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      },
    });
    expect(body).not.toHaveProperty('id');
    expect(body).not.toHaveProperty('status');
    expect(body).not.toHaveProperty('createdAt');
    expect(body).not.toHaveProperty('accountId');
  });

  it('returns charge null and the wallet range when the pending charge is expired', async () => {
    const nowMs = 1_700_000_000_000;
    const now = (): number => nowMs;
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id: '22222222-2222-4222-8222-222222222222',
      accountId: ADA_ID,
      amountSats: 21,
      status: 'pending',
      createdAt: new Date(nowMs - 1),
      expiresAt: new Date(nowMs),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    });
    const { app } = await seededApp({ posStore, now });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: 'Ada',
      username: 'ada',
      minSats: 1,
      maxSats: 100000000,
      charge: null,
    });
  });

  it('returns charge null and the wallet range when the row is cancelled', async () => {
    const nowMs = 1_700_000_000_000;
    const now = (): number => nowMs;
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id: '33333333-3333-4333-8333-333333333333',
      accountId: ADA_ID,
      amountSats: 21,
      status: 'cancelled',
      createdAt: new Date(nowMs),
      expiresAt: new Date(nowMs + 60_000),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    });
    const { app } = await seededApp({ posStore, now });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: 'Ada',
      username: 'ada',
      minSats: 1,
      maxSats: 100000000,
      charge: null,
    });
  });

  it('returns 502 when currentPending throws', async () => {
    const posStore = new InMemoryPosStore();
    posStore.currentPending = async () => {
      throw new Error('till');
    };
    const { app } = await seededApp({ posStore });
    const res = await app.request('/pay/ada');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });
});

describe('POST /pay/:username/invoice', () => {
  it('mints a BOLT11 for an exact satoshi amount on the wallet address', async () => {
    const { app, urls } = await seededApp();
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: PR_SATS }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ pr: PR, amountSats: PR_SATS, sparkInvoice: null, charge: null });
    expect(urls.length).toBeGreaterThan(1);
    expect(urls[0]).toBe(WELL_KNOWN_URL);
    expect(urls[1]).toBe(WELL_KNOWN_URL);
    const callback = urls[2] ?? '';
    expect(callback.startsWith(`${INTERNAL_CALLBACK}?`)).toBe(true);
    const callbackUrl = new URL(callback);
    expect(callbackUrl.searchParams.get('amount')).toBe(String(PR_SATS * 1000));
    expect(callbackUrl.searchParams.has('comment')).toBe(false);
    expect(urls.every((url) => url.startsWith(`${LNURL_SERVER.baseUrl}/`))).toBe(true);
  });

  it('returns 400 when the amount is below the window', async () => {
    const { app } = await seededApp({ minSendable: 5000, maxSendable: 100000 });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 1 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter a whole number of sats' });
  });

  it('returns 400 when the amount is above the window', async () => {
    const { app } = await seededApp({ minSendable: 1000, maxSendable: 5000 });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 6 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter a whole number of sats' });
  });

  it('returns 400 for a non-integer amount', async () => {
    const { app } = await seededApp();
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 1.5 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter a whole number of sats' });
  });

  it('returns 400 when the amount is missing', async () => {
    const { app } = await seededApp();
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter a whole number of sats' });
  });

  it('returns 400 for invalid JSON', async () => {
    const { app } = await seededApp();
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter a whole number of sats' });
  });

  it('returns 404 when the account is unknown', async () => {
    const app = createApp({ authStore: new InMemoryAuthStore() });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 1 }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 for an invalid username', async () => {
    const app = createApp({ authStore: new InMemoryAuthStore() });
    const res = await app.request('/pay/_/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 1 }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 502 when the first well-known fetch throws', async () => {
    const { app } = await seededApp({
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 21 }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('returns 502 when the invoice is not a BOLT11 for that amount', async () => {
    const { app } = await seededApp({
      fetchImpl: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/.well-known/lnurlp/')) {
          return metadataResponse(1000, WIDE_MAX_SENDABLE);
        }
        return new Response(JSON.stringify({ pr: 'lnbc1not-an-invoice' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 21 }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('returns 502 when the provider window is not a safe integer', async () => {
    const unsafeMin = Number.MAX_SAFE_INTEGER + 2;
    const wideUnsafeMax = 1e16;
    const minUnsafe = await seededApp({ minSendable: unsafeMin, maxSendable: wideUnsafeMax });
    const minRes = await minUnsafe.app.request('/pay/ada');
    expect(minRes.status).toBe(502);
    expect(await minRes.json()).toEqual({ error: 'Lightning Address could not be resolved' });
    expect(minUnsafe.urls).toEqual([WELL_KNOWN_URL]);

    const maxUnsafe = await seededApp({ minSendable: 1000, maxSendable: wideUnsafeMax });
    const maxRes = await maxUnsafe.app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 21 }),
    });
    expect(maxRes.status).toBe(502);
    expect(await maxRes.json()).toEqual({ error: 'Lightning Address could not be resolved' });
    expect(maxUnsafe.urls).toEqual([WELL_KNOWN_URL]);
  });

  it('returns 502 when the BOLT11 amount is not the requested amount', async () => {
    const { app } = await seededApp();
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 21 }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('returns 502 when the invoice callback fails', async () => {
    const { app } = await seededApp({
      fetchImpl: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/.well-known/lnurlp/')) {
          return metadataResponse(1000, WIDE_MAX_SENDABLE);
        }
        return new Response('fail', { status: 500 });
      },
    });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 21 }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('returns 502 when getAccountByUsername throws', async () => {
    const { app } = await seededApp({ throwOnLookup: true });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 1 }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('returns 502 when maxSats is below minSats', async () => {
    const { app } = await seededApp({ minSendable: 1500, maxSendable: 1999 });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 1 }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('rejects a different amount while a charge is open without fetching the callback', async () => {
    const nowMs = 1_700_000_000_000;
    const now = (): number => nowMs;
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id: '44444444-4444-4444-8444-444444444444',
      accountId: ADA_ID,
      amountSats: 21,
      status: 'pending',
      createdAt: new Date(nowMs),
      expiresAt: new Date(nowMs + 60_000),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    });
    const { app, urls } = await seededApp({ posStore, now });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 1 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter a whole number of sats' });
    expect(urls.some((url) => url.startsWith(INTERNAL_CALLBACK))).toBe(false);
  });

  it('mints the open charge amount of 250000 sats', async () => {
    const nowMs = 1_700_000_000_000;
    const now = (): number => nowMs;
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id: '55555555-5555-4555-8555-555555555555',
      accountId: ADA_ID,
      amountSats: PR_SATS,
      status: 'pending',
      createdAt: new Date(nowMs),
      expiresAt: new Date(nowMs + 60_000),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    });
    const { app } = await seededApp({ posStore, now });
    const res = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: PR_SATS }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      pr: PR,
      amountSats: PR_SATS,
      sparkInvoice: null,
      charge: '55555555-5555-4555-8555-555555555555',
    });
  });

  it('pins GET to a charge outside the provider window and rejects that POST amount', async () => {
    const nowMs = 1_700_000_000_000;
    const now = (): number => nowMs;
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id: '66666666-6666-4666-8666-666666666666',
      accountId: ADA_ID,
      amountSats: 21,
      status: 'pending',
      createdAt: new Date(nowMs),
      expiresAt: new Date(nowMs + 60_000),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    });
    const { app, urls } = await seededApp({ posStore, now, maxSendable: 5000 });
    const getRes = await app.request('/pay/ada');
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      name: 'Ada',
      username: 'ada',
      minSats: 21,
      maxSats: 21,
      charge: {
        id: '66666666-6666-4666-8666-666666666666',
        amountSats: 21,
        expiresAt: new Date(nowMs + 60_000).toISOString(),
        amountCurrency: null,
        amount: null,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      },
    });
    const postRes = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 21 }),
    });
    expect(postRes.status).toBe(400);
    expect(await postRes.json()).toEqual({ error: 'Enter a whole number of sats' });
    expect(urls.some((url) => url.startsWith(INTERNAL_CALLBACK))).toBe(false);
  });
});

describe('wallet-backed pay link', () => {
  async function walletPayApp(lnurlServer: boolean): Promise<{
    app: Hono;
    seen: SeenRequest[];
  }> {
    const auth = new InMemoryAuthStore();
    await createWalletAccount(auth, ADA_ID, 'wally');
    const { fetchImpl, seen } = walletLnurlFetch('wally', PR);
    const app = new Hono().route(
      '/pay',
      payRoutes({
        auth,
        fetchImpl,
        posStore: new InMemoryPosStore(),
        now: () => 1,
        ...(lnurlServer ? { lnurlServer: LNURL_SERVER } : {}),
      }),
    );
    return { app, seen };
  }

  it('resolves the wallet internally for the card and the invoice', async () => {
    const { app, seen } = await walletPayApp(true);
    const card = await app.request('/pay/wally');
    expect(card.status).toBe(200);
    expect(await card.json()).toMatchObject({ username: 'wally', minSats: 1, maxSats: 1_000_000 });
    const invoice = await app.request('/pay/wally/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: PR_SATS }),
    });
    expect(invoice.status).toBe(200);
    expect(await invoice.json()).toEqual({
      pr: PR,
      amountSats: PR_SATS,
      sparkInvoice: null,
      charge: null,
    });
    expect(allInternal(seen)).toBe(true);
    expect(seen.some((request) => request.url.includes('/lnurlp/wally/invoice?'))).toBe(true);
  });

  it('is not found for a wallet-only member when the LNURL server is off', async () => {
    const { app, seen } = await walletPayApp(false);
    expect((await app.request('/pay/wally')).status).toBe(404);
    expect(seen).toEqual([]);
  });
});

describe('till payments on POST /pay/:username/invoice', () => {
  const NOW_MS = 1_700_000_000_000;
  const CHARGE_ID = '77777777-7777-4777-8777-777777777777';
  const PAYMENT_HASH = decodeBolt11(PR)?.paymentHash ?? '';
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  function events(): string[] {
    return warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => (JSON.parse(arg) as { event: string }).event);
  }

  function pendingCharge(): PosCharge {
    return {
      id: CHARGE_ID,
      accountId: ADA_ID,
      amountSats: PR_SATS,
      status: 'pending',
      createdAt: new Date(NOW_MS),
      expiresAt: new Date(NOW_MS + 60_000),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    };
  }

  async function tillApp(opts: {
    posStore: PosStore;
    sparkInvoices?: SparkInvoiceStore;
    randomBytes?: (length: number) => Uint8Array;
    commentAllowed?: number;
  }): Promise<Hono> {
    const auth = new InMemoryAuthStore();
    await auth.createAccount(createAccount());
    await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
    await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    const fetchImpl = async (input: string | URL | Request): Promise<Response> =>
      String(input).includes('/.well-known/lnurlp/')
        ? metadataResponse(1000, WIDE_MAX_SENDABLE, opts.commentAllowed)
        : invoiceResponse();
    return new Hono().route(
      '/pay',
      payRoutes({
        auth,
        fetchImpl,
        posStore: opts.posStore,
        now: () => NOW_MS,
        lnurlServer: LNURL_SERVER,
        ...(opts.sparkInvoices === undefined ? {} : { sparkInvoices: opts.sparkInvoices }),
        ...(opts.randomBytes === undefined ? {} : { randomBytes: opts.randomBytes }),
      }),
    );
  }

  async function mint(app: Hono, extra: Record<string, unknown> = {}): Promise<Response> {
    return app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: PR_SATS, ...extra }),
    });
  }

  /** The Spark invoice a member send returns for `memo` with id bytes all 1. */
  function memberInvoice(memo?: string): string {
    return encodeSparkInvoice({
      identityPublicKey: WALLET_PUBKEY,
      id: uuidV7(NOW_MS, new Uint8Array(10).fill(1)),
      ...(memo === undefined ? {} : { memo }),
      amountSats: PR_SATS,
    });
  }

  const ONES = (length: number): Uint8Array => new Uint8Array(length).fill(1);

  it('returns one Spark invoice per charge and records the BOLT11 against it', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    let fill = 0;
    const app = await tillApp({
      posStore,
      sparkInvoices: new InMemorySparkInvoiceStore(),
      randomBytes: (length) => new Uint8Array(length).fill((fill += 1)),
    });
    const expected = encodeSparkInvoice({
      identityPublicKey: WALLET_PUBKEY,
      id: uuidV7(NOW_MS, new Uint8Array(10).fill(1)),
      memo: `pos:${CHARGE_ID}`,
      amountSats: PR_SATS,
    });
    const first = await mint(app);
    expect(first.status).toBe(200);
    const answer = { pr: PR, amountSats: PR_SATS, sparkInvoice: expected, charge: CHARGE_ID };
    expect(await first.json()).toEqual(answer);
    const second = await mint(app);
    expect(await second.json()).toEqual(answer);
    expect(fill).toBe(1);
    const watched = await posStore.listWatched(NOW_MS);
    expect(watched).toEqual([
      {
        charge: expect.objectContaining({ id: CHARGE_ID, sparkInvoice: expected }),
        paymentHashes: [PAYMENT_HASH],
      },
    ]);
  });

  it('uses the issue time before the mint, so a mint that ends after expiry still counts', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    const auth = new InMemoryAuthStore();
    await auth.createAccount(createAccount());
    await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
    await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    let clock = NOW_MS;
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (String(input).includes('/.well-known/lnurlp/')) {
        return metadataResponse(1000, WIDE_MAX_SENDABLE);
      }
      clock = NOW_MS + 120_000;
      return invoiceResponse();
    };
    const app = new Hono().route(
      '/pay',
      payRoutes({
        auth,
        fetchImpl,
        posStore,
        now: () => clock,
        lnurlServer: LNURL_SERVER,
        sparkInvoices: new InMemorySparkInvoiceStore(),
      }),
    );
    const body = (await (await mint(app)).json()) as { sparkInvoice: string | null };
    expect(body.sparkInvoice?.startsWith('spark1')).toBe(true);
    expect((await posStore.listWatched(0))[0]?.paymentHashes).toEqual([PAYMENT_HASH]);
  });

  it('records the BOLT11 but returns no Spark invoice when free in-app payments are off', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    const res = await mint(await tillApp({ posStore }));
    expect(await res.json()).toMatchObject({ pr: PR, sparkInvoice: null, charge: CHARGE_ID });
    expect((await posStore.listWatched(NOW_MS))[0]?.paymentHashes).toEqual([PAYMENT_HASH]);
    expect((await posStore.listWatched(NOW_MS))[0]?.charge.sparkInvoice).toBeNull();
  });

  it('returns a Spark invoice for the posted amount without an open charge and records nothing', async () => {
    const posStore = new InMemoryPosStore();
    const res = await mint(
      await tillApp({
        posStore,
        sparkInvoices: new InMemorySparkInvoiceStore(),
        randomBytes: ONES,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      pr: PR,
      amountSats: PR_SATS,
      sparkInvoice: memberInvoice(),
      charge: null,
    });
    expect(await posStore.listWatched(0)).toEqual([]);
    expect(events()).toEqual(['pay.invoice']);
  });

  /** A till app whose mint runs `during` before it answers. */
  async function mintWhile(posStore: PosStore, during: () => Promise<unknown>): Promise<Response> {
    const auth = new InMemoryAuthStore();
    await auth.createAccount(createAccount());
    await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
    await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (String(input).includes('/.well-known/lnurlp/')) {
        return metadataResponse(1000, WIDE_MAX_SENDABLE);
      }
      await during();
      return invoiceResponse();
    };
    const deps = { auth, fetchImpl, posStore, now: () => NOW_MS, lnurlServer: LNURL_SERVER };
    return mint(new Hono().route('/pay', payRoutes(deps)));
  }

  it.each(['paid', 'cancelled'])(
    'names the charge that owns the BOLT11 when it was %s during the mint',
    async (status) => {
      const posStore = new InMemoryPosStore();
      await posStore.create(pendingCharge());
      const res = await mintWhile(posStore, () =>
        status === 'paid'
          ? posStore.markPaid(CHARGE_ID, NOW_MS)
          : posStore.cancelPending(ADA_ID, NOW_MS),
      );
      expect(await res.json()).toMatchObject({ pr: PR, charge: CHARGE_ID });
      expect(await posStore.currentPending(ADA_ID, NOW_MS)).toBeNull();
    },
  );

  it('names a charge that was opened and closed during the mint, and no older one', async () => {
    const older = {
      ...pendingCharge(),
      id: '88888888-8888-4888-8888-888888888888',
      createdAt: new Date(NOW_MS - 20_000),
      status: 'paid' as const,
    };
    const posStore = new InMemoryPosStore();
    await posStore.create(older);
    const alone = await mintWhile(posStore, async () => undefined);
    expect(await alone.json()).toMatchObject({ charge: null });
    const res = await mintWhile(posStore, async () => {
      // The till noted the time before the request arrived, and stored the charge after it.
      await posStore.create({ ...pendingCharge(), createdAt: new Date(NOW_MS - 1_000) });
      await posStore.cancelPending(ADA_ID, NOW_MS);
    });
    expect(await res.json()).toMatchObject({ charge: CHARGE_ID });
  });

  it('names a charge that was stored just before the first read of the newest one', async () => {
    const posStore = new InMemoryPosStore();
    posStore.listForAccount = async () => [pendingCharge()];
    const res = await mint(await tillApp({ posStore }));
    expect(await res.json()).toMatchObject({ charge: CHARGE_ID });
  });

  it.each([1, 2])('answers 502 when read %i of the newest charge fails', async (failing) => {
    const posStore = new InMemoryPosStore();
    let reads = 0;
    posStore.listForAccount = async () => {
      reads += 1;
      if (reads === failing) {
        throw new Error('down');
      }
      return [];
    };
    const res = await mint(await tillApp({ posStore }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
    expect(events()).toEqual(['pay.failed']);
  });

  it('stores the member Spark invoice it returns for the worker to watch', async () => {
    const sparkInvoices = new InMemorySparkInvoiceStore();
    const res = await mint(
      await tillApp({ posStore: new InMemoryPosStore(), sparkInvoices, randomBytes: ONES }),
    );
    expect(await res.json()).toMatchObject({ sparkInvoice: memberInvoice() });
    expect(await sparkInvoices.listOpenMember(new Date(NOW_MS))).toEqual([
      {
        invoice: memberInvoice(),
        kind: 'pay',
        accountId: ADA_ID,
        receiverPubkey: WALLET_PUBKEY,
        amountSats: PR_SATS,
        createdAt: new Date(NOW_MS),
        expiresAt: new Date(NOW_MS + SPARK_INVOICE_WINDOW_MS),
        status: 'open',
        claimedAt: null,
      },
    ]);
  });

  it('starts the member Spark invoice window when it is stored, after a slow mint', async () => {
    const auth = new InMemoryAuthStore();
    await auth.createAccount(createAccount());
    await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
    await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    const storedAt = NOW_MS + 120_000;
    let clock = NOW_MS;
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (String(input).includes('/.well-known/lnurlp/')) {
        return metadataResponse(1000, WIDE_MAX_SENDABLE);
      }
      clock = storedAt;
      return invoiceResponse();
    };
    const sparkInvoices = new InMemorySparkInvoiceStore();
    const app = new Hono().route(
      '/pay',
      payRoutes({
        auth,
        fetchImpl,
        posStore: new InMemoryPosStore(),
        now: () => clock,
        lnurlServer: LNURL_SERVER,
        sparkInvoices,
        randomBytes: ONES,
      }),
    );
    const invoice = encodeSparkInvoice({
      identityPublicKey: WALLET_PUBKEY,
      id: uuidV7(storedAt, new Uint8Array(10).fill(1)),
      amountSats: PR_SATS,
    });
    expect(await (await mint(app)).json()).toMatchObject({ sparkInvoice: invoice });
    expect(await sparkInvoices.listOpenMember(new Date(storedAt))).toEqual([
      expect.objectContaining({
        invoice,
        createdAt: new Date(storedAt),
        expiresAt: new Date(storedAt + SPARK_INVOICE_WINDOW_MS),
      }),
    ]);
  });

  it('still returns the member Spark invoice when storing it fails', async () => {
    const sparkInvoices = new InMemorySparkInvoiceStore();
    vi.spyOn(sparkInvoices, 'issueMember').mockRejectedValue(new Error('down'));
    const res = await mint(
      await tillApp({ posStore: new InMemoryPosStore(), sparkInvoices, randomBytes: ONES }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sparkInvoice: memberInvoice() });
    expect(events()).toEqual(['pay.spark_invoice.store_failed', 'pay.invoice']);
  });

  it('stores no member Spark invoice while a charge is open', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    const sparkInvoices = new InMemorySparkInvoiceStore();
    await mint(await tillApp({ posStore, sparkInvoices, randomBytes: ONES }));
    expect(await sparkInvoices.listOpenMember(new Date(NOW_MS))).toEqual([]);
  });

  it('returns no Spark invoice without an open charge when free in-app payments are off', async () => {
    const posStore = new InMemoryPosStore();
    const res = await mint(await tillApp({ posStore, commentAllowed: 100 }), { comment: 'hi' });
    expect(await res.json()).toMatchObject({ pr: PR, sparkInvoice: null, charge: null });
  });

  it('puts the trimmed comment into the memo without an open charge', async () => {
    const app = await tillApp({
      posStore: new InMemoryPosStore(),
      sparkInvoices: new InMemorySparkInvoiceStore(),
      randomBytes: ONES,
      commentAllowed: 100,
    });
    const body = (await (await mint(app, { comment: '  Thanks for lunch  ' })).json()) as {
      sparkInvoice: string;
    };
    expect(body.sparkInvoice).toBe(memberInvoice('Thanks for lunch'));
  });

  it('cuts the memo to commentAllowed characters', async () => {
    const app = await tillApp({
      posStore: new InMemoryPosStore(),
      sparkInvoices: new InMemorySparkInvoiceStore(),
      randomBytes: ONES,
      commentAllowed: 3,
    });
    const body = (await (await mint(app, { comment: '🍕🍕🍕🍕' })).json()) as {
      sparkInvoice: string;
    };
    expect(body.sparkInvoice).toBe(memberInvoice('🍕🍕🍕'));
  });

  it('cuts the memo to 120 UTF-8 bytes without splitting a character', async () => {
    const app = await tillApp({
      posStore: new InMemoryPosStore(),
      sparkInvoices: new InMemorySparkInvoiceStore(),
      randomBytes: ONES,
      commentAllowed: 500,
    });
    const body = (await (await mint(app, { comment: `a${'🍕'.repeat(40)}` })).json()) as {
      sparkInvoice: string;
    };
    expect(body.sparkInvoice).toBe(memberInvoice(`a${'🍕'.repeat(29)}`));
  });

  it('leaves the memo out for a blank, non-string, or not-allowed comment', async () => {
    const cases: Array<{ commentAllowed?: number; comment: unknown }> = [
      { commentAllowed: 100, comment: '   ' },
      { commentAllowed: 100, comment: 42 },
      { commentAllowed: 100, comment: null },
      { commentAllowed: 0, comment: 'hi' },
      { commentAllowed: -1, comment: 'hi' },
      { comment: 'hi' },
    ];
    for (const { commentAllowed, comment } of cases) {
      const app = await tillApp({
        posStore: new InMemoryPosStore(),
        sparkInvoices: new InMemorySparkInvoiceStore(),
        randomBytes: ONES,
        ...(commentAllowed === undefined ? {} : { commentAllowed }),
      });
      const res = await mint(app, { comment });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        pr: PR,
        amountSats: PR_SATS,
        sparkInvoice: memberInvoice(),
        charge: null,
      });
    }
  });

  it('keeps the charge memo and ignores the comment while a charge is open', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    const app = await tillApp({
      posStore,
      sparkInvoices: new InMemorySparkInvoiceStore(),
      randomBytes: ONES,
      commentAllowed: 100,
    });
    const body = (await (await mint(app, { comment: 'hi' })).json()) as { sparkInvoice: string };
    expect(body.sparkInvoice).toBe(
      encodeSparkInvoice({
        identityPublicKey: WALLET_PUBKEY,
        id: uuidV7(NOW_MS, ONES(10)),
        memo: `pos:${CHARGE_ID}`,
        amountSats: PR_SATS,
      }),
    );
  });

  it('returns no Spark invoice when the BOLT11 mint fails without an open charge', async () => {
    const auth = new InMemoryAuthStore();
    await auth.createAccount(createAccount());
    await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
    await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    const fetchImpl = async (input: string | URL | Request): Promise<Response> =>
      String(input).includes('/.well-known/lnurlp/')
        ? metadataResponse(1000, WIDE_MAX_SENDABLE)
        : new Response('down', { status: 500 });
    const app = new Hono().route(
      '/pay',
      payRoutes({
        auth,
        fetchImpl,
        posStore: new InMemoryPosStore(),
        now: () => NOW_MS,
        lnurlServer: LNURL_SERVER,
        sparkInvoices: new InMemorySparkInvoiceStore(),
      }),
    );
    const res = await mint(app);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
  });

  it('draws the member Spark invoice id from crypto randomness by default', async () => {
    const body = (await (
      await mint(
        await tillApp({
          posStore: new InMemoryPosStore(),
          sparkInvoices: new InMemorySparkInvoiceStore(),
        }),
      )
    ).json()) as { sparkInvoice: string };
    expect(body.sparkInvoice.startsWith('spark1')).toBe(true);
  });

  it('draws the Spark invoice id from crypto randomness by default', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    const body = (await (
      await mint(await tillApp({ posStore, sparkInvoices: new InMemorySparkInvoiceStore() }))
    ).json()) as {
      sparkInvoice: string;
    };
    expect(body.sparkInvoice.startsWith('spark1')).toBe(true);
  });

  function alertFields(): Record<string, unknown>[] {
    return warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => JSON.parse(arg) as Record<string, unknown>)
      .filter((entry) => entry['event'] === 'shop.alert.duplicate_invoice');
  }

  it('answers 502 without the BOLT11 when another payment holds its hash', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    posStore.paymentHashClaims.claimShop(PAYMENT_HASH, 'sp-other', null);
    const issue = vi.spyOn(posStore, 'issueSparkInvoice');
    const res = await mint(
      await tillApp({ posStore, sparkInvoices: new InMemorySparkInvoiceStore() }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
    expect(alertFields()).toEqual([
      expect.objectContaining({ chargeId: CHARGE_ID, paymentId: 'sp-other' }),
    ]);
    expect(alertFields()[0]).not.toHaveProperty('holderChargeId');
    expect(issue).not.toHaveBeenCalled();
    expect(events()).not.toContain('pay.invoice');
  });

  it("answers 502 when another charge's invoice row holds the hash, naming that charge", async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    posStore.paymentHashClaims.claimCharge(PAYMENT_HASH, 'other-charge');
    const res = await mint(await tillApp({ posStore }));
    expect(res.status).toBe(502);
    expect(alertFields()).toEqual([
      expect.objectContaining({ chargeId: CHARGE_ID, holderChargeId: 'other-charge' }),
    ]);
    expect(alertFields()[0]).not.toHaveProperty('paymentId');
  });

  it('hands the BOLT11 out on this_charge and not_open', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    posStore.paymentHashClaims.claimShop(PAYMENT_HASH, 'sp-own', CHARGE_ID);
    const own = await mint(await tillApp({ posStore }));
    expect(own.status).toBe(200);
    expect(((await own.json()) as { pr: string }).pr).toBe(PR);
    const closed = new InMemoryPosStore();
    await closed.create(pendingCharge());
    closed.recordInvoice = async () => ({ outcome: 'not_open' });
    const late = await mint(await tillApp({ posStore: closed }));
    expect(late.status).toBe(200);
    expect(alertFields()).toEqual([]);
  });

  it('still answers with the Spark invoice when recording the BOLT11 fails', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    posStore.recordInvoice = async () => {
      throw new Error('db');
    };
    const body = (await (
      await mint(await tillApp({ posStore, sparkInvoices: new InMemorySparkInvoiceStore() }))
    ).json()) as {
      sparkInvoice: string | null;
    };
    expect(body.sparkInvoice).not.toBeNull();
    expect(events()).toContain('pos.invoice.record_failed');
  });

  it('answers with the BOLT11 and no Spark invoice when storing it fails', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    posStore.issueSparkInvoice = async () => {
      throw new Error('db');
    };
    const res = await mint(
      await tillApp({ posStore, sparkInvoices: new InMemorySparkInvoiceStore() }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ pr: PR, sparkInvoice: null, charge: CHARGE_ID });
    expect(events()).toContain('pos.spark_invoice.issue_failed');
  });

  it('turns Spark invoices on in createApp when free in-app payments resolve', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge());
    const { app } = await seededApp({
      posStore,
      now: () => NOW_MS,
      env: { LNURL_ZAP_NSEC_HEX: 'ab'.repeat(32), SPARK_OPERATOR_URL: '' },
    });
    const body = (await (await mint(app)).json()) as { sparkInvoice: string | null };
    expect(body.sparkInvoice?.startsWith('spark1')).toBe(true);
  });
});

describe('POST /pay/:username/payment', () => {
  const NOW_MS = 1_700_000_000_000;
  const PAYMENT_ID = '99999999-9999-4999-8999-999999999999';
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  function events(): string[] {
    return warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => (JSON.parse(arg) as { event: string }).event);
  }

  interface StubShop {
    offersStablecoins: ReturnType<typeof vi.fn>;
    createForPayer: ReturnType<typeof vi.fn>;
  }

  function stubShop(creation: ShopCreation = { kind: 'unavailable' }, offers = true): StubShop {
    return {
      offersStablecoins: vi.fn(() => offers),
      createForPayer: vi.fn(async () => creation),
    };
  }

  async function paymentApp(
    opts: {
      shop?: StubShop | ShopPayments;
      posStore?: PosStore;
      wallet?: boolean;
      lnurlServer?: boolean;
      fetchImpl?: (input: string | URL | Request) => Promise<Response>;
      maxSendable?: number;
      account?: boolean;
      noShop?: boolean;
    } = {},
  ): Promise<{ app: Hono; auth: InMemoryAuthStore; urls: string[] }> {
    const auth = new InMemoryAuthStore();
    if (opts.account !== false) {
      await auth.createAccount(createAccount());
      if (opts.wallet !== false) {
        await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
        await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
      }
    }
    const urls: string[] = [];
    const fetchImpl =
      opts.fetchImpl ??
      (async (input: string | URL | Request): Promise<Response> => {
        urls.push(String(input));
        return String(input).includes('/.well-known/lnurlp/')
          ? metadataResponse(1000, opts.maxSendable ?? 1_000_000)
          : invoiceResponse();
      });
    const shop = opts.shop ?? stubShop();
    const app = new Hono().route(
      '/pay',
      payRoutes({
        auth,
        fetchImpl,
        posStore: opts.posStore ?? new InMemoryPosStore(),
        now: () => NOW_MS,
        ...(opts.lnurlServer === false ? {} : { lnurlServer: LNURL_SERVER }),
        ...(opts.noShop === true ? {} : { shopPayments: shop as unknown as ShopPayments }),
      }),
    );
    return { app, auth, urls };
  }

  async function post(app: Hono, body: unknown, username = 'ada'): Promise<Response> {
    return app.request(`/pay/${username}/payment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  function pendingCharge(amountSats: number): PosCharge {
    return {
      id: '77777777-7777-4777-8777-777777777777',
      accountId: ADA_ID,
      amountSats,
      status: 'pending',
      createdAt: new Date(NOW_MS),
      expiresAt: new Date(NOW_MS + 60_000),
      paidAt: null,
      sparkInvoice: null,
      amountCurrency: null,
      amountText: null,
      fiatUsd: null,
      fiatChf: null,
      fiatEur: null,
      fiatPhp: null,
    };
  }

  const STABLECOIN_UNAVAILABLE = {
    error: 'Stablecoin payment is unavailable',
    code: 'stablecoin_unavailable',
  };
  const PAYMENT_OPEN = { error: 'A payment is already open', code: 'payment_open' };
  const WHOLE_SATS = { error: 'Enter a whole number of sats' };

  it('order 1: 404 for an invalid username, an unknown account, no verified wallet, or no LNURL server', async () => {
    const cases: Array<{ app: Hono; username: string; shop: StubShop }> = [];
    for (const opts of [
      { username: '_' },
      { username: 'ada', account: false },
      { username: 'ada', wallet: false },
      { username: 'ada', lnurlServer: false },
    ]) {
      const shop = stubShop();
      const { app } = await paymentApp({ ...opts, shop });
      cases.push({ app, username: opts.username, shop });
    }
    for (const { app, username, shop } of cases) {
      const res = await post(app, { amountSats: 21 }, username);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not found' });
      expect(shop.createForPayer).not.toHaveBeenCalled();
    }
  });

  it('answers 404 when the route group has no shop payment service', async () => {
    const { app } = await paymentApp({ noShop: true });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('order 2: 502 when the pay request cannot be resolved', async () => {
    const shop = stubShop();
    const { app } = await paymentApp({
      shop,
      fetchImpl: async () => new Response('down', { status: 500 }),
    });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
    expect(shop.createForPayer).not.toHaveBeenCalled();
  });

  it('order 3: 400 for a body that is not a positive whole number of sats', async () => {
    const shop = stubShop();
    const { app } = await paymentApp({ shop });
    for (const body of [
      'not json',
      { amountSats: 1.5 },
      { amountSats: '21' },
      {},
      { amountSats: 0 },
      { amountSats: -5 },
    ]) {
      const res = await post(app, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(WHOLE_SATS);
    }
    expect(shop.createForPayer).not.toHaveBeenCalled();
  });

  it('order 3 runs before order 4: a bad body with a pending charge is 400', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge(21));
    const { app } = await paymentApp({ posStore });
    const res = await post(app, { amountSats: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(WHOLE_SATS);
  });

  it('order 4: 409 payment_open for a pending till charge, before the range check', async () => {
    const posStore = new InMemoryPosStore();
    await posStore.create(pendingCharge(21));
    const shop = stubShop();
    const { app } = await paymentApp({ posStore, shop });
    // 500 sats is outside the range the pending charge pins (21..21).
    const res = await post(app, { amountSats: 500 });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PAYMENT_OPEN);
    expect(shop.offersStablecoins).not.toHaveBeenCalled();
    expect(shop.createForPayer).not.toHaveBeenCalled();
  });

  it('order 5: 400 when the amount is outside the pay request range', async () => {
    const shop = stubShop();
    const { app } = await paymentApp({ shop, maxSendable: 1_000_000 });
    const res = await post(app, { amountSats: 1001 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(WHOLE_SATS);
    expect(shop.offersStablecoins).not.toHaveBeenCalled();
  });

  it('order 6: 503 stablecoin_unavailable when the username gets no stablecoin rows', async () => {
    const shop = stubShop({ kind: 'unavailable' }, false);
    const { app } = await paymentApp({ shop });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(STABLECOIN_UNAVAILABLE);
    expect(shop.offersStablecoins).toHaveBeenCalledWith('ada');
    expect(shop.createForPayer).not.toHaveBeenCalled();
  });

  it('order 6 with a real service: 503 while the shop payment config is off', async () => {
    const auth = new InMemoryAuthStore();
    const posStore = new InMemoryPosStore();
    const shop = new ShopPayments({
      store: new InMemoryShopPaymentStore(posStore),
      posStore,
      auth,
      lnurlServer: LNURL_SERVER,
      config: null,
      orchestra: null,
      fxSpot: new InMemoryFxSpotStore(),
      fetchImpl: async () => new Response('unexpected', { status: 500 }),
      now: () => NOW_MS,
    });
    const created = vi.spyOn(shop, 'createForPayer');
    const { app } = await paymentApp({ shop, posStore });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(STABLECOIN_UNAVAILABLE);
    expect(created).not.toHaveBeenCalled();
  });

  it('answers 503 through createApp, which builds the service when the LNURL server resolves', async () => {
    const { app } = await seededApp({
      env: {
        ORCHESTRA_BASE_URL: '',
        ORCHESTRA_API_KEY: '',
        SHOP_EVM_RPC: '',
        SHOP_REFUND_ADDRESS: '',
      },
    });
    const res = await post(app as unknown as Hono, { amountSats: 21 });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(STABLECOIN_UNAVAILABLE);
  });

  it('returns the payment id and window end when the creation opens a payment', async () => {
    const payment = {
      id: PAYMENT_ID,
      windowEndsAt: new Date(NOW_MS + 300_000),
    } as unknown as ShopPayment;
    const shop = stubShop({ kind: 'payment', payment });
    const { app } = await paymentApp({ shop });
    const res = await post(app, { amountSats: 21, comment: 'ignored' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      payment: PAYMENT_ID,
      expiresAt: new Date(NOW_MS + 300_000).toISOString(),
    });
    expect(shop.createForPayer).toHaveBeenCalledWith(
      expect.objectContaining({ id: ADA_ID, username: 'ada' }),
      'ada',
      21,
      NOW_MS,
      expect.any(AbortSignal),
    );
  });

  it("passes the request's arrival, taken first, and its abort signal to the creation", async () => {
    let clock = NOW_MS;
    const shop = stubShop();
    const auth = new InMemoryAuthStore();
    await auth.createAccount(createAccount());
    await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
    await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    const app = new Hono().route(
      '/pay',
      payRoutes({
        auth,
        fetchImpl: async () => {
          clock += 3_000;
          return metadataResponse(1000, 1_000_000);
        },
        posStore: new InMemoryPosStore(),
        now: () => clock,
        lnurlServer: LNURL_SERVER,
        shopPayments: shop as unknown as ShopPayments,
      }),
    );
    const controller = new AbortController();
    await app.request('/pay/ada/payment', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: 21 }),
      signal: controller.signal,
    });
    const call = shop.createForPayer.mock.calls[0] as unknown[];
    expect(call[3]).toBe(NOW_MS);
    expect(clock).toBe(NOW_MS + 3_000);
    expect(call[4]).toBeInstanceOf(AbortSignal);
    expect((call[4] as AbortSignal).aborted).toBe(false);
    controller.abort();
    expect((call[4] as AbortSignal).aborted).toBe(true);
  });

  it('order 4 under the creation lock: 409 payment_open when a charge appeared meanwhile', async () => {
    const shop = stubShop({ kind: 'pending_charge' });
    const { app } = await paymentApp({ shop });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PAYMENT_OPEN);
  });

  it('order 8: 502 and pay.invoice_failed when the mint fails', async () => {
    const shop = stubShop({ kind: 'mint_failed' });
    const { app } = await paymentApp({ shop });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
    expect(events()).toContain('pay.invoice_failed');
  });

  it('502 and pay.failed when the creation throws (a store failure)', async () => {
    const shop = stubShop();
    shop.createForPayer.mockRejectedValue(
      Object.assign(new Error('terminating connection'), { code: '57P01' }),
    );
    const { app } = await paymentApp({ shop });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Lightning Address could not be resolved' });
    const logged = warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => JSON.parse(arg) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({
        event: 'pay.failed',
        username: 'ada',
        name: 'Error',
        code: '57P01',
      }),
    );
  });

  it('order 7: 503 stablecoin_unavailable when a creation counter refuses the creation', async () => {
    const creation: ShopCreation = { kind: 'unavailable' };
    const { app } = await paymentApp({ shop: stubShop(creation) });
    const res = await post(app, { amountSats: 21 });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(STABLECOIN_UNAVAILABLE);
  });

  it('a failed route list or no committing pair answers 200 with a Lightning-only payment', async () => {
    for (const routes of [
      { ok: false },
      { ok: true, assets: [], validForMs: 0 },
    ] as OrchestraRoutesResult[]) {
      const auth = new InMemoryAuthStore();
      await auth.createAccount(createAccount());
      await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
      await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
      const posStore = new InMemoryPosStore();
      const orchestra = {
        routes: async () => routes,
        quote: async () => {
          throw new Error('no quote with no pair');
        },
        quoteBudgetLeft: () => 0,
      } as unknown as OrchestraClient;
      const shop = new ShopPayments({
        store: new InMemoryShopPaymentStore(posStore),
        posStore,
        auth,
        lnurlServer: LNURL_SERVER,
        config: {
          orchestraBaseUrl: 'https://orchestration.test',
          orchestraApiKey: 'fn_test',
          evmRpc: new Map(),
          refundAddress: '0x00000000000000000000000000000000000000ff',
        },
        orchestra,
        fxSpot: new InMemoryFxSpotStore(),
        fetchImpl: async (input: string | URL | Request) => {
          const url = String(input);
          return url.includes('/.well-known/lnurlp/')
            ? metadataResponse(1000, WIDE_MAX_SENDABLE)
            : invoiceResponse();
        },
        now: () => NOW_MS,
      });
      const { app } = await paymentApp({ shop, posStore, maxSendable: WIDE_MAX_SENDABLE });
      const res = await post(app, { amountSats: PR_SATS });
      expect(res.status, JSON.stringify(routes)).toBe(200);
      const body = (await res.json()) as { payment: string };
      expect(typeof body.payment).toBe('string');
    }
  });

  it('valid routes whose quotes all fail or fail the offer checks answer 200 with a Lightning-only payment', async () => {
    for (const outcome of ['fail', 'offer-check'] as const) {
      const auth = new InMemoryAuthStore();
      await auth.createAccount(createAccount());
      await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
      await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
      const posStore = new InMemoryPosStore();
      const routes = vi.fn(async () => ({
        ok: true as const,
        validForMs: 60_000,
        assets: [
          {
            chain: 'polygon',
            asset: 'USDT',
            contractAddress: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
            decimals: 6,
            exactOutToLightning: true,
          },
        ],
      }));
      const quote = vi.fn(async () =>
        outcome === 'fail'
          ? { ok: false as const, reason: 'unavailable' as const, sent: true }
          : {
              ok: true as const,
              quote: {
                quoteId: 'oq-bad-offer',
                depositAddress: '0x00000000000000000000000000000000000000aa',
                amountIn: '1',
                requiredAmountIn: '1',
                maxAcceptedAmountIn: '1',
                targetAmountOut: String(PR_SATS),
                expiresAt: new Date(NOW_MS + 120_000).toISOString(),
                transaction: {
                  chainId: 1,
                  to: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
                  data: '0x',
                  value: '0',
                },
              },
            },
      );
      const orchestra = {
        routes,
        quote,
        quoteBudgetLeft: () => 240,
      } as unknown as OrchestraClient;
      const store = new InMemoryShopPaymentStore(posStore);
      const shop = new ShopPayments({
        store,
        posStore,
        auth,
        lnurlServer: LNURL_SERVER,
        config: {
          orchestraBaseUrl: 'https://orchestration.test',
          orchestraApiKey: 'fn_test',
          evmRpc: new Map([[137, 'https://rpc.test/137']]),
          refundAddress: '0x00000000000000000000000000000000000000ff',
        },
        orchestra,
        fxSpot: new InMemoryFxSpotStore({
          asOf: new Date(NOW_MS - 1_000).toISOString(),
          source: 'test',
          rates: { USD: '100000' },
        }),
        fetchImpl: async (input: string | URL | Request) => {
          const url = String(input);
          return url.includes('/.well-known/lnurlp/')
            ? metadataResponse(1000, WIDE_MAX_SENDABLE)
            : invoiceResponse();
        },
        now: () => NOW_MS,
      });
      const { app } = await paymentApp({ shop, posStore, maxSendable: WIDE_MAX_SENDABLE });
      const res = await post(app, { amountSats: PR_SATS });
      expect(res.status, outcome).toBe(200);
      const body = (await res.json()) as { payment: string };
      await vi.waitFor(() => expect(quote).toHaveBeenCalledTimes(1));
      const quotes = await store.transaction((tx) => tx.quotesOf(body.payment));
      expect(quotes).toHaveLength(1);
      expect(quotes[0]!.transferAmounts.map((entry) => entry.method)).toEqual(['Lightning']);
    }
  });

  it('answers 200 before a never-answering Orchestra; the first quote is Lightning-only', async () => {
    const auth = new InMemoryAuthStore();
    await auth.createAccount(createAccount());
    await auth.claimSparkPubkey(ADA_ID, WALLET_PUBKEY);
    await auth.markSparkPubkeyVerified(ADA_ID, WALLET_PUBKEY, 'ada', 2);
    const posStore = new InMemoryPosStore();
    const routes = vi.fn(() => new Promise<OrchestraRoutesResult>(() => undefined));
    const orchestra = {
      routes,
      quote: async () => {
        throw new Error('no quote before the route list answers');
      },
      quoteBudgetLeft: () => 240,
    } as unknown as OrchestraClient;
    const store = new InMemoryShopPaymentStore(posStore);
    const shop = new ShopPayments({
      store,
      posStore,
      auth,
      lnurlServer: LNURL_SERVER,
      config: {
        orchestraBaseUrl: 'https://orchestration.test',
        orchestraApiKey: 'fn_test',
        evmRpc: new Map(),
        refundAddress: '0x00000000000000000000000000000000000000ff',
      },
      orchestra,
      fxSpot: new InMemoryFxSpotStore(),
      fetchImpl: async (input: string | URL | Request) => {
        const url = String(input);
        return url.includes('/.well-known/lnurlp/')
          ? metadataResponse(1000, WIDE_MAX_SENDABLE)
          : invoiceResponse();
      },
      now: () => NOW_MS,
    });
    const { app } = await paymentApp({ shop, posStore, maxSendable: WIDE_MAX_SENDABLE });
    const res = await post(app, { amountSats: PR_SATS });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { payment: string };
    // The route list is still pending: the answer did not await it.
    expect(routes).toHaveBeenCalled();
    const payment = await store.transaction((tx) => tx.getPayment(body.payment));
    expect(payment).not.toBeNull();
    const quotes = await store.transaction((tx) => tx.quotesOf(body.payment));
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.transferAmounts.map((entry) => entry.method)).toEqual(['Lightning']);
  });

  it('keeps POST /pay/:username/invoice on the shared body and range checks', async () => {
    const { app, urls } = await paymentApp({ maxSendable: WIDE_MAX_SENDABLE });
    const bad = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual(WHOLE_SATS);
    const ok = await app.request('/pay/ada/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: PR_SATS }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ pr: PR, amountSats: PR_SATS, charge: null });
    expect(urls.some((url) => url.includes('/lnurlp/ada/invoice?'))).toBe(true);
  });
});

describe('GET pay charge receipt', () => {
  it('returns a paid charge by id and omits accountId and sparkInvoice', async () => {
    const nowMs = 1_700_000_000_000;
    const id = '88888888-8888-4888-8888-888888888888';
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id,
      accountId: ADA_ID,
      amountSats: 21,
      status: 'paid',
      createdAt: new Date(nowMs),
      expiresAt: new Date(nowMs + 60_000),
      paidAt: new Date(nowMs + 1_000),
      sparkInvoice: 'spark1secret',
      amountCurrency: 'PHP',
      amountText: '12.00',
      fiatUsd: '0.24',
      fiatChf: '0.22',
      fiatEur: '0.23',
      fiatPhp: null,
    });
    const { app } = await seededApp({ posStore, now: () => nowMs });
    const expected = {
      id,
      amountSats: 21,
      status: 'paid',
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 60_000).toISOString(),
      paidAt: new Date(nowMs + 1_000).toISOString(),
      amountCurrency: 'PHP',
      amount: '12.00',
      amountUsd: '0.24',
      amountChf: '0.22',
      amountEur: '0.23',
      amountPhp: '12.00',
    };
    const byId = await app.request(`/pay/charges/${id}`);
    expect(byId.status).toBe(200);
    const byIdBody = (await byId.json()) as Record<string, unknown>;
    expect(byIdBody).toEqual(expected);
    expect(byIdBody).not.toHaveProperty('accountId');
    expect(byIdBody).not.toHaveProperty('sparkInvoice');
    const byName = await app.request(`/pay/ada/charges/${id}`);
    expect(byName.status).toBe(200);
    expect(await byName.json()).toEqual(expected);
    expect((await app.request(`/pay/bea/charges/${id}`)).status).toBe(404);
    expect((await app.request('/pay/charges/99999999-9999-4999-8999-999999999999')).status).toBe(
      404,
    );
    expect((await app.request('/pay/charges/not-a-uuid')).status).toBe(404);
  });

  it('returns 404 when the username cannot be normalised', async () => {
    const id = '88888888-8888-4888-8888-888888888888';
    const { app } = await seededApp();
    const res = await app.request(`/pay/_/charges/${id}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'Not found' });
    expect(body).not.toHaveProperty('accountId');
    expect(body).not.toHaveProperty('sparkInvoice');
  });

  it('returns 404 when the account is unknown', async () => {
    const id = '88888888-8888-4888-8888-888888888888';
    const { app } = await seededApp();
    const res = await app.request(`/pay/bea/charges/${id}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'Not found' });
    expect(body).not.toHaveProperty('accountId');
    expect(body).not.toHaveProperty('sparkInvoice');
  });

  it('returns 404 when ada has no charge with that id', async () => {
    const id = '99999999-9999-4999-8999-999999999999';
    const { app } = await seededApp();
    const res = await app.request(`/pay/ada/charges/${id}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'Not found' });
    expect(body).not.toHaveProperty('accountId');
    expect(body).not.toHaveProperty('sparkInvoice');
  });

  it('returns 404 when the charge belongs to another account', async () => {
    const nowMs = 1_700_000_000_000;
    const id = '77777777-7777-4777-8777-777777777777';
    const posStore = new InMemoryPosStore();
    await posStore.create({
      id,
      accountId: '00000000-0000-4000-8000-000000000099',
      amountSats: 21,
      status: 'paid',
      createdAt: new Date(nowMs),
      expiresAt: new Date(nowMs + 60_000),
      paidAt: new Date(nowMs + 1_000),
      sparkInvoice: 'spark1secret',
      amountCurrency: 'PHP',
      amountText: '12.00',
      fiatUsd: '0.24',
      fiatChf: '0.22',
      fiatEur: '0.23',
      fiatPhp: null,
    });
    const { app } = await seededApp({ posStore, now: () => nowMs });
    const res = await app.request(`/pay/ada/charges/${id}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'Not found' });
    expect(body).not.toHaveProperty('accountId');
    expect(body).not.toHaveProperty('sparkInvoice');
  });
});
