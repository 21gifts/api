import { Hono } from 'hono';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { InMemoryApiLogStore } from '@/lib/api-log';
import {
  clientRateLimitKey,
  readCheckedRequestMeta,
  resolveTrustedProxies,
} from '@/lib/client-address';
import { InMemoryDiagnosticStore } from '@/lib/diagnostic-log';
import { DEBUG_AUTH_LOGINS_PER_MINUTE } from '@/routes/debug-auth';
import { createApp } from '@/server';
import { serverWithPeer } from '@/__tests__/helpers/server-with-peer';
import { TestKeyring, signerLine } from '@/__tests__/helpers/ssh-operator-keys';

/** The limiter key of a request from `peer` that carries `header` as `cf-connecting-ip`. */
async function keyOf(
  peer: string | null,
  header?: string,
  env: Record<string, string | undefined> = {},
): Promise<string | null> {
  const trustedProxies = resolveTrustedProxies(env);
  const app = new Hono().get('/', (c) => c.json(clientRateLimitKey(c, trustedProxies)));
  const res = await app.request(
    '/',
    header === undefined ? {} : { headers: { 'cf-connecting-ip': header } },
    peer === null ? undefined : serverWithPeer(peer),
  );
  return (await res.json()) as string | null;
}

describe('clientRateLimitKey', () => {
  it('counts the client a proxy on loopback or a private network names', async () => {
    for (const peer of [
      '127.0.0.1',
      '::1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      'fd00::5',
      '::ffff:172.18.0.5',
    ]) {
      expect([peer, await keyOf(peer, '203.0.113.9')]).toEqual([peer, 'ip:203.0.113.9']);
    }
  });

  it('ignores the header of a public peer', async () => {
    for (const peer of ['198.51.100.4', '172.15.255.255', '172.32.0.1', '11.0.0.1']) {
      expect(await keyOf(peer, '203.0.113.9')).toBe(`peer:${peer}`);
    }
    expect(await keyOf('2001:db8:1:2::9', '203.0.113.9')).toBe('peer:2001:db8:1:2::/64');
  });

  it('falls back to the peer when a trusted proxy names no valid client', async () => {
    expect(await keyOf('172.18.0.5')).toBe('peer:172.18.0.5');
    expect(await keyOf('172.18.0.5', 'not-an-ip')).toBe('peer:172.18.0.5');
  });

  it('keeps a client named by a proxy apart from a direct peer of the same address', async () => {
    expect(await keyOf('172.18.0.5', '198.51.100.4')).toBe('ip:198.51.100.4');
    expect(await keyOf('198.51.100.4')).toBe('peer:198.51.100.4');
  });

  it('counts an IPv6 client by its /64 in every spelling', async () => {
    for (const client of [
      '2001:db8:1:2::1',
      '2001:DB8:1:2:ffff:ffff:ffff:ffff',
      '2001:0db8:0001:0002:0:0:0:5',
    ]) {
      expect(await keyOf('172.18.0.5', client)).toBe('ip:2001:db8:1:2::/64');
    }
    expect(await keyOf('172.18.0.5', '2001:db8:1:3::1')).toBe('ip:2001:db8:1:3::/64');
    expect(await keyOf('172.18.0.5', '2001:db8::1')).toBe('ip:2001:db8:0:0::/64');
    expect(await keyOf('172.18.0.5', '::ffff:203.0.113.9')).toBe('ip:203.0.113.9');
  });

  it('reads a link-local peer without its zone id', async () => {
    expect(await keyOf('fe80::1%eth0', '203.0.113.9')).toBe('peer:fe80:0:0:0::/64');
  });

  it('has no key, and reads no header, when the peer is unknown', async () => {
    expect(await keyOf(null, '203.0.113.9')).toBeNull();
    expect(await keyOf('unknown', '203.0.113.9')).toBeNull();
    const app = new Hono().get('/', (c) =>
      c.json(clientRateLimitKey(c, resolveTrustedProxies({}))),
    );
    for (const server of [{ requestIP: () => null }, {}]) {
      expect(await (await app.request('/', {}, server)).json()).toBeNull();
    }
  });
});

describe('readCheckedRequestMeta', () => {
  /** The logged address of a request from `peer` that carries `header`. */
  async function loggedIp(peer: string | null, header?: string): Promise<string | null> {
    const app = new Hono().get('/', (c) =>
      c.json(readCheckedRequestMeta(c, resolveTrustedProxies({})).clientIp),
    );
    const init = header === undefined ? {} : { headers: { 'cf-connecting-ip': header } };
    const res = await app.request('/', init, peer === null ? undefined : serverWithPeer(peer));
    return (await res.json()) as string | null;
  }

  it('records the whole address a trusted proxy names', async () => {
    expect(await loggedIp('172.18.0.5', '203.0.113.9')).toBe('203.0.113.9');
    expect(await loggedIp('::1', '2001:db8:1:2::9')).toBe('2001:db8:1:2::9');
    expect(await loggedIp('172.18.0.5', '::ffff:203.0.113.9')).toBe('203.0.113.9');
  });

  it('records the peer when it is no trusted proxy, whatever the header says', async () => {
    expect(await loggedIp('198.51.100.4', '203.0.113.9')).toBe('198.51.100.4');
    expect(await loggedIp('198.51.100.4')).toBe('198.51.100.4');
    expect(await loggedIp('2001:db8:1:2::9', '203.0.113.9')).toBe('2001:db8:1:2::9');
    expect(await loggedIp('fe80::1%eth0')).toBe('fe80::1');
  });

  it('records nothing when no client is known', async () => {
    expect(await loggedIp('172.18.0.5')).toBeNull();
    expect(await loggedIp('172.18.0.5', 'not-an-ip')).toBeNull();
    expect(await loggedIp(null, '203.0.113.9')).toBeNull();
  });

  it('keeps the other validated fields', async () => {
    const app = new Hono().get('/', (c) =>
      c.json(readCheckedRequestMeta(c, resolveTrustedProxies({}))),
    );
    const init = { headers: { 'cf-ipcountry': 'ch', 'user-agent': 'Test Agent' } };
    expect(await (await app.request('/', init, serverWithPeer('172.18.0.5'))).json()).toEqual({
      clientIp: null,
      clientCountry: 'CH',
      cfRay: null,
      userAgent: 'Test Agent',
      acceptLanguage: null,
      origin: null,
    });
  });

  it('is what the app writes to the request log and the diagnostics', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
      body: JSON.stringify({ event: 'client.probe' }),
    };
    for (const [peer, logged] of [
      ['172.18.0.5', '203.0.113.9'],
      ['198.51.100.4', '198.51.100.4'],
    ] as const) {
      const apiLogStore = new InMemoryApiLogStore();
      const diagnosticStore = new InMemoryDiagnosticStore();
      const app = createApp({ env: {}, apiLogStore, diagnosticStore });
      expect((await app.request('/diagnostics', init, serverWithPeer(peer))).status).toBe(204);
      await vi.waitFor(async () => {
        expect((await apiLogStore.listLatest(1))[0]?.clientIp).toBe(logged);
      });
      const rows = await diagnosticStore.listLatest(10);
      expect(rows.map((row) => row.fields['clientIp'])).toEqual(rows.map(() => logged));
      expect(rows.some((row) => row.source === 'client')).toBe(true);
    }
    warn.mockRestore();
  });
});

describe('resolveTrustedProxies', () => {
  it('replaces the default with the configured ranges', async () => {
    const env = { TRUSTED_PROXY_CIDRS: ' 198.51.100.0/24 , 2001:db8:ff::/48 ' };
    expect(await keyOf('198.51.100.200', '203.0.113.9', env)).toBe('ip:203.0.113.9');
    expect(await keyOf('2001:db8:ff:1::1', '203.0.113.9', env)).toBe('ip:203.0.113.9');
    expect(await keyOf('198.51.101.1', '203.0.113.9', env)).toBe('peer:198.51.101.1');
    expect(await keyOf('172.18.0.5', '203.0.113.9', env)).toBe('peer:172.18.0.5');
  });

  it('uses the default for a blank value', () => {
    expect(resolveTrustedProxies({ TRUSTED_PROXY_CIDRS: '  ' })).toEqual(resolveTrustedProxies({}));
  });

  it('trusts no peer with none', async () => {
    const env = { TRUSTED_PROXY_CIDRS: 'none' };
    expect(await keyOf('127.0.0.1', '203.0.113.9', env)).toBe('peer:127.0.0.1');
  });

  it('refuses anything that is no CIDR range, and a whole address family', () => {
    for (const value of [
      '10.0.0.0',
      '10.0.0.0/33',
      '10.0.0.0/08',
      '0.0.0.0/0',
      '::/0',
      '::1/129',
      '::ffff:10.0.0.0/104',
      '::ffff:10.0.0.0/8',
      '10.0.0/8',
      '10.0.0.0/8,',
      '10.0.0.0/8,none',
      'proxy/8',
    ]) {
      expect(() => resolveTrustedProxies({ TRUSTED_PROXY_CIDRS: value }), value).toThrow(
        'Invalid TRUSTED_PROXY_CIDRS',
      );
    }
  });
});

describe('abuse limits in the app', () => {
  const ring = new TestKeyring();
  const signersDir = ring.signersDir({
    read: [signerLine('reader', ring.key('reader'))],
    write: [],
    admin: [],
  });
  let warn: MockInstance<(...args: unknown[]) => void>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  afterAll(() => {
    ring.dispose();
  });

  /** An app with the operator login on, and a login attempt naming `client` through `peer`. */
  function app(cidrs?: string): (peer: string, client: string) => Promise<number> {
    const created = createApp({
      env: {
        DEBUG_ALLOWED_SIGNERS_DIR: signersDir,
        DEBUG_SIGNING_NAMESPACE: '21gifts-debug-dev',
        TRUSTED_PROXY_CIDRS: cidrs,
      },
      now: () => 1_000_000,
    });
    return async (peer, client) => {
      const init = { method: 'POST', headers: { 'cf-connecting-ip': client }, body: '{}' };
      return (await created.request('/debug/auth', init, serverWithPeer(peer))).status;
    };
  }

  it('stops a public peer that names a new client on every request', async () => {
    const attempt = app();
    for (let i = 0; i < DEBUG_AUTH_LOGINS_PER_MINUTE; i += 1) {
      expect(await attempt('198.51.100.4', `203.0.113.${i}`)).toBe(400);
    }
    expect(await attempt('198.51.100.4', '203.0.113.200')).toBe(429);
    expect(await attempt('198.51.100.5', '203.0.113.200')).toBe(400);
  });

  it('gives every client behind the proxy a bucket of its own', async () => {
    const attempt = app();
    for (let i = 0; i < DEBUG_AUTH_LOGINS_PER_MINUTE; i += 1) {
      expect(await attempt('172.18.0.5', '203.0.113.1')).toBe(400);
    }
    expect(await attempt('172.18.0.5', '203.0.113.1')).toBe(429);
    expect(await attempt('172.18.0.5', '203.0.113.2')).toBe(400);
  });

  // The remaining limit, the wallet pay request, needs a verified wallet: well-known.test.ts.
  it.each([
    { method: 'POST', path: '/lnurlpay/x', limit: 30, served: 404, limited: 429 },
    { method: 'POST', path: '/lnurlpay/x/transfer', limit: 30, served: 404, limited: 429 },
    { method: 'POST', path: '/lnurlpay/x/recover', limit: 30, served: 404, limited: 429 },
    { method: 'GET', path: '/lnurlpay/x/metadata', limit: 120, served: 404, limited: 429 },
    { method: 'GET', path: '/lnurlp/nobody/invoice', limit: 20, served: 404, limited: 429 },
    { method: 'GET', path: '/verify/abc', limit: 120, served: 200, limited: 429 },
    { method: 'GET', path: '/lnurlp/cb/nobody', limit: 120, served: 404, limited: 503 },
    { method: 'GET', path: '/lnurlp/tx/nobody', limit: 120, served: 404, limited: 503 },
    { method: 'GET', path: '/lnurlp/wait/x', limit: 120, served: 404, limited: 429 },
    { method: 'POST', path: '/auth/passkey/recovery/begin', limit: 30, served: 400, limited: 429 },
    { method: 'POST', path: '/auth/passkey/recovery/finish', limit: 30, served: 400, limited: 429 },
    { method: 'GET', path: '/debug/auth/challenge', limit: 30, served: 200, limited: 429 },
    { method: 'POST', path: '/debug/auth', limit: 10, served: 400, limited: 429 },
  ])(
    '$method $path limits one client behind the proxy and still serves another',
    async ({ method, path, limit, served, limited }) => {
      const created = createApp({
        env: {
          DEBUG_ALLOWED_SIGNERS_DIR: signersDir,
          DEBUG_SIGNING_NAMESPACE: '21gifts-debug-dev',
          LNURL_SERVER_URL: 'http://lnurl.test',
          PUBLIC_BASE_URL: 'https://example.test',
        },
        allowedOrigins: ['http://localhost:3000'],
        webAuthnRpId: 'localhost',
        fetchImpl: async () => new Response('{}', { status: 200 }),
        now: () => 1_000_000,
      });
      const send = async (client: string): Promise<number> => {
        const init = {
          method,
          headers: { origin: 'http://localhost:3000', 'cf-connecting-ip': client },
        };
        return (await created.request(path, init, serverWithPeer('172.18.0.5'))).status;
      };
      for (let i = 0; i < limit; i += 1) {
        expect(await send('203.0.113.1')).toBe(served);
      }
      expect(await send('203.0.113.1')).toBe(limited);
      expect(await send('203.0.113.2')).toBe(served);
    },
  );

  it('reads TRUSTED_PROXY_CIDRS from the env of the app', async () => {
    const attempt = app('none');
    for (let i = 0; i < DEBUG_AUTH_LOGINS_PER_MINUTE; i += 1) {
      expect(await attempt('172.18.0.5', `203.0.113.${i}`)).toBe(400);
    }
    expect(await attempt('172.18.0.5', '203.0.113.200')).toBe(429);
    expect(() => app('everyone')).toThrow('Invalid TRUSTED_PROXY_CIDRS');
  });
});
