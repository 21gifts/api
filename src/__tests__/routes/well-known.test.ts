import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { createApp } from '@/server';
import { InMemoryAuthStore, type AuthStore } from '@/lib/auth/store';
import { resolveTrustedProxies } from '@/lib/client-address';
import type { LnurlServerConfig } from '@/lib/config';
import { LNURL_PAY_REQUEST_TIMEOUT_MS } from '@/lib/lnurl-server';
import type { FetchFn } from '@/lib/lnurlp';
import { InMemoryPosStore } from '@/lib/pos-store';
import { POS_CHARGE_TTL_MS } from '@/lib/pos-charge';
import {
  ShopPayments,
  noPendingPaymentBody,
  shopErrorBody,
  shopResponse,
  type ShopPayLinkAnswer,
  type ShopPayLinkQuery,
} from '@/lib/shop-payment';
import { InMemoryFxSpotStore } from '@/lib/fx-spot-store';
import { InMemoryShopPaymentStore } from '@/lib/shop-payment-store';
import { wellKnownRoutes } from '@/routes/well-known';
import { resolveWriteSet, writeRelayUrls } from '@/lib/nostr/relays';
import { PAYMENT_ID } from '@/__tests__/helpers/shop-proof-fixture';
import { SHOP, USER, open, v2Harness, type V2Harness } from '@/__tests__/helpers/shop-v2-fixture';

const PUBKEY = `02${'a'.repeat(64)}`;
const LNURL_CONFIG: LnurlServerConfig = {
  baseUrl: 'http://lnurl.test',
  publicBaseUrl: 'https://example.test',
  host: 'example.test',
};
const NOW = 1_000_000;
const TRUSTED = resolveTrustedProxies({});

function parsedEvents(warn: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((call) => call[0])
    .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
    .map((arg) => JSON.parse(arg) as Record<string, unknown>);
}

async function seedVerifiedWallet(store: InMemoryAuthStore): Promise<void> {
  await store.createAccount({
    id: '00000000-0000-4000-8000-000000000001',
    linkingKey: null,
    role: 'basis',
    name: 'Ada',
    username: 'ada',
    forumLawsDismissed: false,
    location: null,
    viewKey: 'cd'.repeat(32),
    createdAt: 1,
    rulesAgreedAt: null,
    walletRequired: true,
  });
  await store.claimSparkPubkey('00000000-0000-4000-8000-000000000001', PUBKEY);
  await store.markSparkPubkeyVerified('00000000-0000-4000-8000-000000000001', PUBKEY, 'ada', NOW);
}

function walletPayDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag: 'payRequest',
    callback: 'https://example.test/lnurlp/ada/invoice',
    metadata: '[["text/plain","ada"]]',
    minSendable: 1000,
    maxSendable: 4_000_000_000,
    commentAllowed: 255,
    ...overrides,
  };
}

describe('GET /.well-known/nostr.json', () => {
  it('returns names and CORS', async () => {
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: '00000000-0000-4000-8000-000000000001',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'cd'.repeat(32),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await auth.setNostrKeyIfAbsent('00000000-0000-4000-8000-000000000001', {
      pubkey: 'aa'.repeat(32),
      ciphertext: new Uint8Array(16),
      kekId: 1,
      custody: 'custodial',
    });
    const app = createApp({ authStore: auth });
    const res = await app.request('/.well-known/nostr.json?name=ada');
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const body = (await res.json()) as { names: Record<string, string> };
    expect(body.names['ada']).toBe('aa'.repeat(32));
  });

  it('names the relays of the env injected into createApp', async () => {
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: '00000000-0000-4000-8000-000000000001',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'cd'.repeat(32),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await auth.setNostrKeyIfAbsent('00000000-0000-4000-8000-000000000001', {
      pubkey: 'aa'.repeat(32),
      ciphertext: new Uint8Array(16),
      kekId: 1,
      custody: 'custodial',
    });
    const env = { NOSTR_RELAY_SPACE: 'wss://injected.example' };
    const app = createApp({ authStore: auth, env });
    const res = await app.request('/.well-known/nostr.json?name=ada');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { relays: Record<string, string[]> };
    expect(body.relays['aa'.repeat(32)]).toEqual(writeRelayUrls(resolveWriteSet(env)));
    expect(body.relays['aa'.repeat(32)]).toContain('wss://injected.example');
  });

  it('returns 503 when the store throws', async () => {
    const auth = new InMemoryAuthStore();
    auth.listAccounts = async () => {
      throw new Error('boom');
    };
    const app = createApp({ authStore: auth });
    const res = await app.request('/.well-known/nostr.json');
    expect(res.status).toBe(503);
  });

  it('keeps CORS * when Origin is a foreign site', async () => {
    const app = createApp({ authStore: new InMemoryAuthStore() });
    const res = await app.request('/.well-known/nostr.json', {
      headers: { Origin: 'https://example.com' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('answers OPTIONS preflight with CORS *', async () => {
    const app = createApp({ authStore: new InMemoryAuthStore() });
    const res = await app.request('/.well-known/nostr.json', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://example.com',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect([200, 204]).toContain(res.status);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('GET /.well-known/lnurlp/:username', () => {
  it('returns 404 for a member without a verified wallet and never fetches', async () => {
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: '00000000-0000-4000-8000-000000000001',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'cd'.repeat(32),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    const fetchImpl = vi.fn<FetchFn>();
    const app = createApp({
      authStore: auth,
      fetchImpl,
      env: {
        ...process.env,
        LNURL_SERVER_URL: LNURL_CONFIG.baseUrl,
        PUBLIC_BASE_URL: LNURL_CONFIG.publicBaseUrl,
      },
    });
    const res = await app.request('/.well-known/lnurlp/Ada');
    expect(res.status).toBe(404);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual(shopErrorBody(404, 'Not found'));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 404 when the username is unknown or invalid', async () => {
    const app = createApp({ authStore: new InMemoryAuthStore() });
    const missing = await app.request('/.well-known/lnurlp/ada');
    expect(missing.status).toBe(404);
    const invalid = await app.request('/.well-known/lnurlp/_');
    expect(invalid.status).toBe(404);
  });

  it('returns 502 when the username lookup throws', async () => {
    const auth = new InMemoryAuthStore();
    auth.getAccountByUsername = async () => {
      throw new Error('db');
    };
    const app = createApp({ authStore: auth });
    const res = await app.request('/.well-known/lnurlp/ada');
    expect(res.status).toBe(502);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual(shopErrorBody(502, 'Lightning Address could not be resolved'));
  });

  describe('wallet-backed payRequest', () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it('serves the LNURL server document with a 5s timeout and fixed Host', async () => {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      let seenInit: RequestInit | undefined;
      const fetchImpl: FetchFn = async (input, init) => {
        expect(String(input)).toBe('http://lnurl.test/.well-known/lnurlp/ada');
        seenInit = init;
        return new Response(JSON.stringify(walletPayDoc()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth,
          fetchImpl,
          now: () => NOW,
          lnurlServer: LNURL_CONFIG,
        }),
      );
      const res = await app.request('/.well-known/lnurlp/Ada');
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(await res.json()).toEqual(walletPayDoc());
      expect(seenInit?.headers).toEqual({ host: 'example.test' });
      expect(timeoutSpy).toHaveBeenCalledWith(LNURL_PAY_REQUEST_TIMEOUT_MS);
      expect(
        parsedEvents(warn).some((e) => e['event'] === 'lnurlp.resolved' && e['username'] === 'ada'),
      ).toBe(true);
      timeoutSpy.mockRestore();
    });

    it('pins min/max to a pending point-of-sale charge', async () => {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      const posStore = new InMemoryPosStore();
      await posStore.create({
        id: '11111111-1111-4111-8111-111111111111',
        accountId: '00000000-0000-4000-8000-000000000001',
        amountSats: 21,
        status: 'pending',
        createdAt: new Date(NOW),
        expiresAt: new Date(NOW + POS_CHARGE_TTL_MS),
        paidAt: null,
        sparkInvoice: null,
        amountCurrency: null,
        amountText: null,
        fiatUsd: null,
        fiatChf: null,
        fiatEur: null,
        fiatPhp: null,
      });
      const fetchImpl: FetchFn = async () =>
        new Response(JSON.stringify(walletPayDoc()), { status: 200 });
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth,
          fetchImpl,
          posStore,
          now: () => NOW,
          lnurlServer: LNURL_CONFIG,
        }),
      );
      const res = await app.request('/.well-known/lnurlp/ada');
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ minSendable: 21_000, maxSendable: 21_000 });
    });

    it('returns 404 when the upstream returns 404', async () => {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth,
          fetchImpl: async () => new Response('', { status: 404 }),
          lnurlServer: LNURL_CONFIG,
        }),
      );
      const res = await app.request('/.well-known/lnurlp/ada');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(shopErrorBody(404, 'Not found'));
    });

    it('returns 503 when the upstream is unreachable, non-2xx, or returns invalid JSON', async () => {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      const cases: FetchFn[] = [
        async () => {
          throw new Error('offline');
        },
        async () => new Response('err', { status: 500 }),
        async () => new Response('not-json', { status: 200 }),
      ];
      for (const fetchImpl of cases) {
        const app = new Hono().route(
          '/.well-known',
          wellKnownRoutes({ trustedProxies: TRUSTED, auth, fetchImpl, lnurlServer: LNURL_CONFIG }),
        );
        const res = await app.request('/.well-known/lnurlp/ada');
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual(
          shopErrorBody(503, 'Lightning Address could not be resolved'),
        );
      }
      expect(
        parsedEvents(warn).some(
          (e) => e['event'] === 'lnurlp.unreachable' && e['username'] === 'ada',
        ),
      ).toBe(true);
    });

    it('returns 503 when walletPayRequest rejects the document', async () => {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth,
          fetchImpl: async () =>
            new Response(JSON.stringify(walletPayDoc({ tag: 'withdrawRequest' })), {
              status: 200,
            }),
          lnurlServer: LNURL_CONFIG,
        }),
      );
      const res = await app.request('/.well-known/lnurlp/ada');
      expect(res.status).toBe(503);
    });

    it('returns 429 after the wallet-branch rate limit', async () => {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      let calls = 0;
      const fetchImpl: FetchFn = async () => {
        calls += 1;
        return new Response(JSON.stringify(walletPayDoc()), { status: 200 });
      };
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth,
          fetchImpl,
          now: () => NOW,
          lnurlServer: LNURL_CONFIG,
        }),
      );
      const scan = async (client: string): Promise<Response> =>
        app.request(
          '/.well-known/lnurlp/ada',
          { headers: { 'cf-connecting-ip': client } },
          { requestIP: () => ({ address: '172.18.0.5', family: 'IPv4', port: 1 }) },
        );
      for (let i = 0; i < 120; i += 1) {
        expect((await scan('203.0.113.80')).status).toBe(200);
      }
      const limited = await scan('203.0.113.80');
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual(shopErrorBody(429, 'Too many requests'));
      expect(calls).toBe(120);
      // Another client behind the same proxy has a count of its own.
      expect((await scan('203.0.113.81')).status).toBe(200);
    });

    it('returns 404 for an unknown username even when the LNURL server is configured', async () => {
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth: new InMemoryAuthStore(),
          fetchImpl: async () => {
            throw new Error('fetch must not be called');
          },
          lnurlServer: LNURL_CONFIG,
        }),
      );
      const res = await app.request('/.well-known/lnurlp/missing');
      expect(res.status).toBe(404);
    });

    it('returns 404 when the wallet is claimed but not verified', async () => {
      const auth = new InMemoryAuthStore();
      await auth.createAccount({
        id: '00000000-0000-4000-8000-000000000001',
        linkingKey: null,
        role: 'basis',
        name: 'Ada',
        username: 'ada',
        forumLawsDismissed: false,
        location: null,
        viewKey: 'cd'.repeat(32),
        createdAt: 1,
        rulesAgreedAt: null,
        walletRequired: true,
      });
      await auth.claimSparkPubkey('00000000-0000-4000-8000-000000000001', PUBKEY);
      const fetchImpl = vi.fn<FetchFn>();
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({ trustedProxies: TRUSTED, auth, fetchImpl, lnurlServer: LNURL_CONFIG }),
      );
      const res = await app.request('/.well-known/lnurlp/ada');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(shopErrorBody(404, 'Not found'));
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(
        parsedEvents(warn).some((e) => e['event'] === 'lnurlp.unknown' && e['username'] === 'ada'),
      ).toBe(true);
    });

    it('returns 404 for a verified wallet when lnurlServer is omitted', async () => {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      const fetchImpl = vi.fn<FetchFn>();
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({ trustedProxies: TRUSTED, auth, fetchImpl }),
      );
      const res = await app.request('/.well-known/lnurlp/ada');
      expect(res.status).toBe(404);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });
});

describe('GET /.well-known/lnurlp/:username with shop payments', () => {
  const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  /** A service stub whose `payLink` records its arguments and answers `answer`. */
  function stubShop(answer: ShopPayLinkAnswer): {
    shop: ShopPayments;
    payLink: ReturnType<typeof vi.fn>;
  } {
    const payLink = vi.fn(async () => answer);
    return { shop: { payLink } as unknown as ShopPayments, payLink };
  }

  async function mountShop(
    shopPayments: ShopPayments,
    posStore = new InMemoryPosStore(),
  ): Promise<Hono> {
    const auth = new InMemoryAuthStore();
    await seedVerifiedWallet(auth);
    return new Hono().route(
      '/.well-known',
      wellKnownRoutes({
        trustedProxies: TRUSTED,
        auth,
        fetchImpl: async () => new Response(JSON.stringify(walletPayDoc()), { status: 200 }),
        posStore,
        now: () => NOW,
        lnurlServer: LNURL_CONFIG,
        shopPayments,
      }),
    );
  }

  it('returns the service response as is', async () => {
    const { shop } = stubShop({
      kind: 'response',
      response: shopResponse({ answered: 'by the service' }, 200),
    });
    const app = await mountShop(shop);
    const res = await app.request('/.well-known/lnurlp/ada');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answered: 'by the service' });
  });

  it("serves today's unpinned request when the service answers without a pin", async () => {
    const { shop, payLink } = stubShop({ kind: 'today', pinSats: null });
    const app = await mountShop(shop);
    const res = await app.request('/.well-known/lnurlp/ada');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual(walletPayDoc());
    const query: ShopPayLinkQuery = { timeout: null, method: null, asset: null, repeated: false };
    expect(payLink).toHaveBeenCalledWith(
      expect.objectContaining({ id: ACCOUNT_ID }),
      'ada',
      walletPayDoc()['metadata'],
      query,
      NOW,
    );
  });

  it("passes the fetch's arrival, taken before the wallet's pay request resolves", async () => {
    const { shop, payLink } = stubShop({ kind: 'today', pinSats: null });
    const auth = new InMemoryAuthStore();
    await seedVerifiedWallet(auth);
    let clock = NOW;
    const app = new Hono().route(
      '/.well-known',
      wellKnownRoutes({
        trustedProxies: TRUSTED,
        auth,
        fetchImpl: async () => {
          clock += 3_000;
          return new Response(JSON.stringify(walletPayDoc()), { status: 200 });
        },
        posStore: new InMemoryPosStore(),
        now: () => clock,
        lnurlServer: LNURL_CONFIG,
        shopPayments: shop,
      }),
    );
    expect((await app.request('/.well-known/lnurlp/ada')).status).toBe(200);
    expect(clock).toBe(NOW + 3_000);
    expect(payLink.mock.calls[0]?.[4]).toBe(NOW);
  });

  it("pins today's request to the service's sats", async () => {
    const { shop } = stubShop({ kind: 'today', pinSats: 42 });
    const app = await mountShop(shop);
    const res = await app.request('/.well-known/lnurlp/ada');
    expect(await res.json()).toEqual(walletPayDoc({ minSendable: 42_000, maxSendable: 42_000 }));
  });

  it('passes timeout, method, and asset through, and flags a repeated key', async () => {
    const { shop, payLink } = stubShop({ kind: 'today', pinSats: null });
    const app = await mountShop(shop);
    await app.request('/.well-known/lnurlp/ada?timeout=5&method=Polygon&asset=USDT&quote=q1');
    expect(payLink.mock.calls[0]?.[3]).toEqual({
      timeout: '5',
      method: 'Polygon',
      asset: 'USDT',
      repeated: false,
    });
    for (const key of ['quote', 'method', 'asset']) {
      await app.request(`/.well-known/lnurlp/ada?${key}=a&${key}=b`);
      expect(payLink.mock.lastCall?.[3]).toMatchObject({ repeated: true });
    }
    expect(payLink).toHaveBeenCalledTimes(4);
  });

  it('answers 502 when the service throws', async () => {
    const shop = {
      payLink: async () => {
        throw new Error('boom');
      },
    } as unknown as ShopPayments;
    const app = await mountShop(shop);
    const res = await app.request('/.well-known/lnurlp/ada');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual(shopErrorBody(502, 'Lightning Address could not be resolved'));
  });

  describe('with version=2', () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(walletPayDoc())));

    /** The route over an open payment of the shop, with every outside call recorded. */
    async function mountV2(): Promise<{ app: Hono; h: V2Harness; auth: AuthStore }> {
      fetchImpl.mockClear();
      const h = v2Harness();
      await open(h);
      const auth = {
        getAccountByUsername: async (name: string) =>
          name === USER
            ? SHOP
            : name === 'bob'
              ? { ...SHOP, sparkPubkeyVerifiedAt: null }
              : undefined,
      } as unknown as AuthStore;
      const app = new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth,
          fetchImpl,
          now: () => h.clock.now,
          lnurlServer: LNURL_CONFIG,
          shopPayments: h.shop,
          shopPaymentsV2: h.v2,
        }),
      );
      return { app, h, auth };
    }

    it('answers the scan from the database, without any outside call', async () => {
      const { app, h } = await mountV2();
      const res = await app.request('/.well-known/lnurlp/Shop?version=2');
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(await res.json()).toMatchObject({
        version: 2,
        id: USER,
        quote: {
          id: expect.stringMatching(new RegExp(`^${PAYMENT_ID}\\.`)),
          payment: PAYMENT_ID,
        },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(h.routes).not.toHaveBeenCalled();
      expect(h.quote).not.toHaveBeenCalled();
      expect(h.find).not.toHaveBeenCalled();
      expect(h.rpcCalls).toEqual([]);
    });

    it('answers every other version as if it were absent', async () => {
      const { app } = await mountV2();
      for (const query of ['', '?version=1', '?version=02', '?version=2&version=2']) {
        const body = await (await app.request(`/.well-known/lnurlp/shop${query}`)).json();
        expect(body).not.toHaveProperty('version');
      }
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    });

    it('answers UNKNOWN_LINK for an invalid, unknown, or unverified username', async () => {
      const { app } = await mountV2();
      for (const name of ['_', 'missing', 'bob']) {
        const res = await app.request(`/.well-known/lnurlp/${name}?version=2`);
        expect(res.status).toBe(404);
        expect(await res.json()).toMatchObject({ version: 2, code: 'UNKNOWN_LINK' });
      }
    });

    it('answers RATE_LIMITED over the client limit', async () => {
      const { app } = await mountV2();
      const headers = { 'cf-connecting-ip': '203.0.113.120' };
      for (let i = 0; i < 120; i += 1) {
        await app.request('/.well-known/lnurlp/shop?version=2', { headers });
      }
      const res = await app.request('/.well-known/lnurlp/shop?version=2', { headers });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'RATE_LIMITED', retryAfter: 60 });
    });

    it('answers INTERNAL_ERROR and logs when the lookup fails', async () => {
      const { app, auth } = await mountV2();
      vi.spyOn(auth, 'getAccountByUsername').mockRejectedValue(new Error('down'));
      for (const [name, username] of [
        ['shop', 'shop'],
        ['Shop', 'shop'],
      ]) {
        const res = await app.request(`/.well-known/lnurlp/${name}?version=2`);
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ version: 2, code: 'INTERNAL_ERROR' });
        expect(parsedEvents(warn)).toContainEqual(
          expect.objectContaining({ event: 'lnurlp.failed', username }),
        );
      }
    });
  });

  describe('with a real service and no Orchestra config', () => {
    function realShop(posStore: InMemoryPosStore, auth: InMemoryAuthStore): ShopPayments {
      return new ShopPayments({
        store: new InMemoryShopPaymentStore(posStore),
        posStore,
        auth,
        lnurlServer: LNURL_CONFIG,
        config: null,
        orchestra: null,
        fxSpot: new InMemoryFxSpotStore(),
        fetchImpl: async () => new Response('unexpected', { status: 500 }),
        now: () => NOW,
      });
    }

    async function mountReal(posStore: InMemoryPosStore): Promise<Hono> {
      const auth = new InMemoryAuthStore();
      await seedVerifiedWallet(auth);
      return new Hono().route(
        '/.well-known',
        wellKnownRoutes({
          trustedProxies: TRUSTED,
          auth,
          fetchImpl: async () => new Response(JSON.stringify(walletPayDoc()), { status: 200 }),
          posStore,
          now: () => NOW,
          lnurlServer: LNURL_CONFIG,
          shopPayments: realShop(posStore, auth),
        }),
      );
    }

    it('pins a pending charge without a shop payment', async () => {
      const posStore = new InMemoryPosStore();
      await posStore.create({
        id: '11111111-1111-4111-8111-111111111111',
        accountId: ACCOUNT_ID,
        amountSats: 21,
        status: 'pending',
        createdAt: new Date(NOW),
        expiresAt: new Date(NOW + POS_CHARGE_TTL_MS),
        paidAt: null,
        sparkInvoice: null,
        amountCurrency: null,
        amountText: null,
        fiatUsd: null,
        fiatChf: null,
        fiatEur: null,
        fiatPhp: null,
      });
      const app = await mountReal(posStore);
      const res = await app.request('/.well-known/lnurlp/ada');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(walletPayDoc({ minSendable: 21_000, maxSendable: 21_000 }));
    });

    it("serves today's request with nothing open and no timeout", async () => {
      const app = await mountReal(new InMemoryPosStore());
      const res = await app.request('/.well-known/lnurlp/ada');
      expect(await res.json()).toEqual(walletPayDoc());
    });

    it("answers the standard's 404 with timeout=0 and nothing open", async () => {
      const app = await mountReal(new InMemoryPosStore());
      const res = await app.request('/.well-known/lnurlp/ada?timeout=0');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(noPendingPaymentBody('ada', 'Ada'));
    });
  });
});
