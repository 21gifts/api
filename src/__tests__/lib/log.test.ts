import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { InMemoryApiLogStore } from '@/lib/api-log';
import { issueSession } from '@/lib/auth/service';
import { InMemoryAuthStore } from '@/lib/auth/store';
import { resolveTrustedProxies } from '@/lib/client-address';
import {
  errorLogFields,
  logEvent,
  requestLog,
  requestLogPath,
  setAddressRefKey,
  setDiagnosticSink,
} from '@/lib/log';
import { expectedAddressRef } from '@/__tests__/helpers/address-ref';
import { seededOperatorLogin } from '@/__tests__/helpers/operator-key-token';
import { serverWithPeer } from '@/__tests__/helpers/server-with-peer';
import type { OperatorLogin } from '@/lib/operator-login';

const trustedProxies = resolveTrustedProxies({});
/** What Bun passes to the app when the request comes from the proxy. */
const proxy = serverWithPeer('172.18.0.5');

function parsedEvents(warn: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((call) => call[0])
    .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
    .map((arg) => JSON.parse(arg) as Record<string, unknown>);
}

describe('logEvent', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setDiagnosticSink(null);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    setDiagnosticSink(null);
    setAddressRefKey(null);
  });

  it('prints addressRef instead of address and hands the sink the address', () => {
    const sink = vi.fn();
    setDiagnosticSink(sink);
    setAddressRefKey('  key-one  ');
    logEvent('spend.ping.ok', { address: 'Ada@Example.com', reason: 'x' });
    expect(parsedEvents(warn)[0]).toEqual({
      ts: expect.any(String) as unknown,
      event: 'spend.ping.ok',
      addressRef: expectedAddressRef('ada@example.com', 'key-one'),
      reason: 'x',
    });
    expect(String(warn.mock.calls[0]?.[0]).toLowerCase()).not.toContain('ada@example.com');
    expect(sink).toHaveBeenCalledWith('spend.ping.ok', { address: 'Ada@Example.com', reason: 'x' });
  });

  it('derives a 12-hex addressRef that depends on the key', () => {
    setAddressRefKey('key-one');
    logEvent('e', { address: 'ada@example.com' });
    setAddressRefKey('key-two');
    logEvent('e', { address: 'ada@example.com' });
    const [first, second] = parsedEvents(warn);
    expect(first?.['addressRef']).toMatch(/^[0-9a-f]{12}$/);
    expect(second?.['addressRef']).toMatch(/^[0-9a-f]{12}$/);
    expect(first?.['addressRef']).not.toBe(second?.['addressRef']);
  });

  it.each([undefined, null, '', '   '])(
    'prints the marker for address when the key is %j',
    (key) => {
      setAddressRefKey('key-one');
      setAddressRefKey(key);
      logEvent('e', { address: 'ada@example.com' });
      expect(parsedEvents(warn)[0]?.['address']).toBe('[address]');
      expect('addressRef' in (parsedEvents(warn)[0] ?? {})).toBe(false);
    },
  );

  it('prints the marker for an email-shaped part of any other string field', () => {
    const sink = vi.fn();
    setDiagnosticSink(sink);
    setAddressRefKey('key-one');
    const fields = {
      recipient: 'ada@example.com',
      path: '/pay/ada@example.com/invoice',
      note: 'ada@example.com, bob@example.org',
      encoded: '/pay/ada%40example.com',
      long: `${'a'.repeat(200)}@example.com`,
      percent: '100%40 off',
      plain: 'no at sign',
      handle: 'user@localhost',
      count: 2,
      ok: true,
    };
    logEvent('e', fields);
    const line = parsedEvents(warn)[0];
    expect(line?.['recipient']).toBe('[address]');
    expect(line?.['path']).toBe('/pay/[address]/invoice');
    expect(line?.['note']).toBe('[address], [address]');
    expect(line?.['encoded']).toBe('/pay/[address]');
    expect(line?.['long']).toBe('[address]');
    expect(line?.['percent']).toBe('100%40 off');
    expect(line?.['plain']).toBe('no at sign');
    expect(line?.['handle']).toBe('user@localhost');
    expect(line?.['count']).toBe(2);
    expect(line?.['ok']).toBe(true);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('example.');
    expect(sink).toHaveBeenCalledWith('e', fields);
  });

  it('writes ts and event with no extra fields', () => {
    logEvent('x');
    expect(warn).toHaveBeenCalledTimes(1);
    const events = parsedEvents(warn);
    expect(events).toHaveLength(1);
    const line = events[0];
    expect(line).toBeDefined();
    expect(typeof line?.['ts']).toBe('string');
    expect(new Date(line?.['ts'] as string).toISOString()).toBe(line?.['ts']);
    expect(line?.['event']).toBe('x');
    expect(Object.keys(line ?? {}).sort()).toEqual(['event', 'ts']);
  });

  it('round-trips extra fields with correct types', () => {
    logEvent('auth.login.ok', { accountId: 'acc', firstLogin: true });
    const events = parsedEvents(warn);
    expect(events).toHaveLength(1);
    expect(events[0]?.['event']).toBe('auth.login.ok');
    expect(events[0]?.['accountId']).toBe('acc');
    expect(events[0]?.['firstLogin']).toBe(true);
  });

  it('calls the sink after the console line with the same event and fields', () => {
    const order: string[] = [];
    warn.mockImplementation(() => {
      order.push('console');
    });
    const sink = vi.fn(() => {
      order.push('sink');
    });
    setDiagnosticSink(sink);
    logEvent('e', { accountId: 'a' });
    expect(order).toEqual(['console', 'sink']);
    expect(sink).toHaveBeenCalledWith('e', { accountId: 'a' });
  });

  it('does not let a throwing sink escape logEvent', () => {
    setDiagnosticSink(() => {
      throw new Error('sink');
    });
    expect(() => {
      logEvent('e', { accountId: 'a' });
    }).not.toThrow();
    expect(parsedEvents(warn).some((e) => e['event'] === 'e')).toBe(true);
  });

  it('prints a nested logEvent from a sink without re-entering the sink', () => {
    const sink = vi.fn(() => {
      logEvent('inner');
    });
    setDiagnosticSink(sink);
    logEvent('outer');
    expect(sink).toHaveBeenCalledTimes(1);
    expect(parsedEvents(warn).map((e) => e['event'])).toEqual(['outer', 'inner']);
  });

  it('does not call a previous sink after setDiagnosticSink(null)', () => {
    const sink = vi.fn();
    setDiagnosticSink(sink);
    logEvent('first');
    setDiagnosticSink(null);
    sink.mockClear();
    logEvent('second');
    expect(sink).not.toHaveBeenCalled();
  });

  it('does not add clientIp outside a request', () => {
    logEvent('probe');
    expect(parsedEvents(warn)[0]).not.toHaveProperty('clientIp');
  });
});

describe('errorLogFields', () => {
  it('keeps the measured Bun SQL error scalars and drops the message', () => {
    const error = Object.assign(new Error('invalid input syntax for type uuid: "secret-value"'), {
      name: 'PostgresError',
      code: 'ERR_POSTGRES_SERVER_ERROR',
      errno: '22P02',
    });
    const fields = errorLogFields(error);
    expect(fields).toEqual({
      name: 'PostgresError',
      code: 'ERR_POSTGRES_SERVER_ERROR',
      errno: '22P02',
    });
    expect(JSON.stringify(fields)).not.toContain('secret-value');
  });

  it('keeps code and errno from a plain object', () => {
    expect(errorLogFields({ code: 'ECONNRESET', errno: '08006' })).toEqual({
      code: 'ECONNRESET',
      errno: '08006',
    });
  });

  it('drops names, codes, and errnos outside the allowlist', () => {
    const error = Object.assign(new Error('boom'), {
      name: 'Bad Name: https://pay.example/cb?k=1',
      code: 'has space',
      errno: -61,
    });
    expect(errorLogFields(error)).toEqual({});
    expect(errorLogFields({ code: 'x'.repeat(41), errno: 'y'.repeat(41) })).toEqual({});
  });

  it('returns no fields for primitives and null', () => {
    expect(errorLogFields('invalid input syntax for type uuid: "secret-value"')).toEqual({});
    expect(errorLogFields(null)).toEqual({});
    expect(errorLogFields(undefined)).toEqual({});
  });
});

describe('requestLogPath', () => {
  it('leaves /info unchanged', () => {
    expect(requestLogPath('/info')).toBe('/info');
  });

  it('redacts a 64-hex view key segment', () => {
    expect(requestLogPath('/view/' + 'a'.repeat(64))).toBe('/view/:viewKey');
  });

  it('redacts a non-key single segment after /view/', () => {
    expect(requestLogPath('/view/not-a-key')).toBe('/view/:viewKey');
  });

  it('leaves /view without a segment unchanged', () => {
    expect(requestLogPath('/view')).toBe('/view');
  });

  it('redacts a trailing slash after the view-key segment', () => {
    expect(requestLogPath('/view/' + 'a'.repeat(64) + '/')).toBe('/view/:viewKey/');
  });

  it('redacts extra segments after the view-key segment', () => {
    expect(requestLogPath('/view/a/b')).toBe('/view/:viewKey/b');
  });

  it('redacts the held-share box id segment', () => {
    expect(requestLogPath('/me/held-shares/' + 'a'.repeat(32))).toBe('/me/held-shares/:id');
    expect(requestLogPath('/me/held-shares/x/y')).toBe('/me/held-shares/:id/y');
    expect(requestLogPath('/me/held-shares')).toBe('/me/held-shares');
  });

  it('leaves unrelated paths unchanged', () => {
    expect(requestLogPath('/preview/x')).toBe('/preview/x');
  });
});

describe('requestLog', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  function appWithRequestLog(store = new InMemoryApiLogStore()): Hono {
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore: new InMemoryAuthStore(),
        awaitWrite: true,
      }),
    );
    app.get('/healthz', (c) => c.text('ok'));
    app.get('/info', (c) => c.text('info'));
    app.get('/probe', (c) => {
      logEvent('probe');
      return c.text('probe');
    });
    app.get('/probe-explicit', (c) => {
      logEvent('probe', { clientIp: 'kept' });
      return c.text('probe');
    });
    app.options('/info', (c) => c.body(null, 204));
    app.get('/view/:viewKey', (c) => c.json({ error: 'Not found' }, 404));
    return app;
  }

  it('skips http.request for GET /healthz', async () => {
    const store = new InMemoryApiLogStore();
    await appWithRequestLog(store).request('/healthz');
    expect(parsedEvents(warn).some((e) => e['event'] === 'http.request')).toBe(false);
    expect(await store.listLatest(10)).toEqual([]);
  });

  it('skips http.request for OPTIONS', async () => {
    const store = new InMemoryApiLogStore();
    await appWithRequestLog(store).request('/info', { method: 'OPTIONS' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'http.request')).toBe(false);
    expect(await store.listLatest(10)).toEqual([]);
  });

  it('emits http.request for GET /info', async () => {
    const store = new InMemoryApiLogStore();
    await appWithRequestLog(store).request('/info');
    const httpEvents = parsedEvents(warn).filter((e) => e['event'] === 'http.request');
    expect(httpEvents).toHaveLength(1);
    const line = httpEvents[0];
    expect(line?.['method']).toBe('GET');
    expect(line?.['path']).toBe('/info');
    expect(typeof line?.['status']).toBe('number');
    expect(Number.isInteger(line?.['ms'])).toBe(true);
    const rows = await store.listLatest(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.method).toBe('GET');
    expect(rows[0]?.path).toBe('/info');
    expect(rows[0]?.authKind).toBe('none');
    expect(rows[0]?.accountId).toBeNull();
  });

  it('logs and stores all validated client metadata', async () => {
    const store = new InMemoryApiLogStore();
    await appWithRequestLog(store).request(
      '/info',
      {
        headers: {
          'cf-connecting-ip': '192.0.2.1',
          'cf-ipcountry': 't1',
          'cf-ray': '0123456789aBCDef-ZrH',
          'user-agent': 'Test Agent',
          'accept-language': 'de-CH',
          origin: 'https://21.gifts',
        },
      },
      proxy,
    );
    const line = parsedEvents(warn).find((event) => event['event'] === 'http.request');
    expect(line).toMatchObject({
      clientIp: '192.0.2.1',
      clientCountry: 'T1',
      cfRay: '0123456789aBCDef-ZrH',
      userAgent: 'Test Agent',
      acceptLanguage: 'de-CH',
      origin: 'https://21.gifts',
    });
    expect((await store.listLatest(10))[0]).toMatchObject({
      clientIp: '192.0.2.1',
      clientCountry: 'T1',
      cfRay: '0123456789aBCDef-ZrH',
      userAgent: 'Test Agent',
      acceptLanguage: 'de-CH',
      origin: 'https://21.gifts',
    });
  });

  it('stores invalid clientIp as null and omits it from the log line', async () => {
    const store = new InMemoryApiLogStore();
    await appWithRequestLog(store).request(
      '/info',
      { headers: { 'cf-connecting-ip': 'not-an-ip' } },
      proxy,
    );
    const line = parsedEvents(warn).find((event) => event['event'] === 'http.request');
    expect(line).not.toHaveProperty('clientIp');
    expect((await store.listLatest(10))[0]?.clientIp).toBeNull();
  });

  it('logs the peer, not the header, when the peer is no trusted proxy', async () => {
    const store = new InMemoryApiLogStore();
    await appWithRequestLog(store).request(
      '/probe',
      { headers: { 'cf-connecting-ip': '192.0.2.1' } },
      serverWithPeer('198.51.100.4'),
    );
    for (const event of ['probe', 'http.request']) {
      const line = parsedEvents(warn).find((entry) => entry['event'] === event);
      expect([event, line?.['clientIp']]).toEqual([event, '198.51.100.4']);
    }
    expect((await store.listLatest(10))[0]?.clientIp).toBe('198.51.100.4');
  });

  it('adds request clientIp to logEvent inside the request', async () => {
    await appWithRequestLog().request(
      '/probe',
      { headers: { 'cf-connecting-ip': '192.0.2.1' } },
      proxy,
    );
    const probe = parsedEvents(warn).find((event) => event['event'] === 'probe');
    expect(probe?.['clientIp']).toBe('192.0.2.1');
  });

  it('prints request client fields unchanged, including an email-shaped user agent', async () => {
    await appWithRequestLog().request('/probe', {
      headers: { 'user-agent': 'crawler (ops@example.com)' },
    });
    const probe = parsedEvents(warn).find((event) => event['event'] === 'probe');
    expect(probe?.['userAgent']).toBe('crawler (ops@example.com)');
  });

  it('lets explicit logEvent fields override request client metadata', async () => {
    await appWithRequestLog().request(
      '/probe-explicit',
      { headers: { 'cf-connecting-ip': '192.0.2.1' } },
      proxy,
    );
    const probe = parsedEvents(warn).find((event) => event['event'] === 'probe');
    expect(probe?.['clientIp']).toBe('kept');
  });

  it('emits http.request for GET /view/<64-hex> with redacted path', async () => {
    const key = 'a'.repeat(64);
    await appWithRequestLog().request('/view/' + key);
    const httpEvents = parsedEvents(warn).filter((e) => e['event'] === 'http.request');
    expect(httpEvents).toHaveLength(1);
    expect(httpEvents[0]?.['path']).toBe('/view/:viewKey');
    const raw = warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))[0];
    expect(raw).toBeDefined();
    expect(raw).not.toContain(key);
  });

  it('classifies a key token at the request start, so a token that expires during the handler keeps its operator', async () => {
    let clock = 1_700_000_000_000;
    const keys = await seededOperatorLogin(() => clock);
    const store = new InMemoryApiLogStore();
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore: new InMemoryAuthStore(),
        operatorLogin: keys.operatorLogin,
        now: () => clock,
        awaitWrite: true,
      }),
    );
    app.get('/slow', (c) => {
      clock += 15 * 60_000;
      return c.text('done');
    });
    const res = await app.request('/slow', {
      headers: { authorization: `Bearer ${keys.tokens.read}` },
    });
    expect(res.status).toBe(200);
    const rows = await store.listLatest(10);
    expect(rows.map((row) => [row.authKind, row.operator])).toEqual([['debug', 'op-read']]);
    expect(rows[0]?.createdAt.getTime()).toBe(clock);
  });

  it('stores none for any bearer that is no key or session token', async () => {
    const keys = await seededOperatorLogin();
    const store = new InMemoryApiLogStore();
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore: new InMemoryAuthStore(),
        operatorLogin: keys.operatorLogin,
        awaitWrite: true,
      }),
    );
    app.get('/info', (c) => c.text('info'));
    await app.request('/info', { headers: { authorization: 'Bearer spend-secret' } });
    await app.request('/info', { headers: { authorization: 'Bearer e2e-debug-token' } });
    const rows = await store.listLatest(10);
    expect(rows.map((row) => [row.authKind, row.operator]).sort()).toEqual([
      ['none', null],
      ['none', null],
    ]);
  });

  it('keeps the operator when the token row is deleted by a cleanup during the handler', async () => {
    let clock = 1_700_000_000_000;
    const keys = await seededOperatorLogin(() => clock);
    const store = new InMemoryApiLogStore();
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore: new InMemoryAuthStore(),
        operatorLogin: keys.operatorLogin,
        now: () => clock,
        awaitWrite: true,
      }),
    );
    app.get('/slow', async (c) => {
      clock += 15 * 60_000;
      // What a concurrent login does first: delete every expired challenge and token.
      await keys.operatorLoginStore.deleteExpired(clock);
      return c.text('done');
    });
    const res = await app.request('/slow', {
      headers: { authorization: `Bearer ${keys.tokens.write}` },
    });
    expect(res.status).toBe(200);
    expect(await keys.operatorLogin.resolveBearer(`Bearer ${keys.tokens.write}`)).toBeNull();
    const rows = await store.listLatest(10);
    expect(rows.map((row) => [row.authKind, row.operator])).toEqual([['debug', 'op-write']]);
  });

  it('serves the request, logs the failure, and does not look up again when the early key lookup fails', async () => {
    let lookups = 0;
    const failing = {
      resolveBearer: () => {
        lookups += 1;
        return Promise.reject(new Error('db'));
      },
    } as unknown as OperatorLogin;
    const store = new InMemoryApiLogStore();
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore: new InMemoryAuthStore(),
        operatorLogin: failing,
        awaitWrite: true,
      }),
    );
    app.get('/info', (c) => c.text('info'));
    const res = await app.request('/info', {
      headers: { authorization: `Bearer op_${'a'.repeat(43)}` },
    });
    expect(res.status).toBe(200);
    const rows = await store.listLatest(10);
    expect(rows.map((row) => [row.authKind, row.operator])).toEqual([['none', null]]);
    expect(lookups).toBe(1);
    expect(parsedEvents(warn).some((e) => e['event'] === 'api_log.key_lookup.failed')).toBe(true);
  });

  it('still stores a none row when session lookup throws', async () => {
    const store = new InMemoryApiLogStore();
    const authStore = new InMemoryAuthStore();
    vi.spyOn(authStore, 'getSession').mockRejectedValue(new Error('db'));
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore,
        awaitWrite: true,
      }),
    );
    app.get('/info', (c) => c.text('info'));
    const res = await app.request('/info', { headers: { authorization: 'Bearer tok' } });
    expect(res.status).toBe(200);
    const rows = await store.listLatest(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.authKind).toBe('none');
    expect(rows[0]?.accountId).toBeNull();
    expect(parsedEvents(warn).some((e) => e['event'] === 'api_log.write.failed')).toBe(false);
  });

  it('returns the response while the audit write is still pending', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    let finished = false;
    const store = {
      append: async (): Promise<void> => {
        started = true;
        await gate;
        finished = true;
      },
      listLatest: async () => [],
      listPage: async () => [],
    };
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore: new InMemoryAuthStore(),
      }),
    );
    app.get('/info', (c) => c.text('info'));
    const res = await app.request('/info');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('info');
    await vi.waitFor(() => {
      expect(started).toBe(true);
    });
    expect(finished).toBe(false);
    release();
    await vi.waitFor(() => {
      expect(finished).toBe(true);
    });
  });

  it('logs api_log.write.failed when append throws and keeps the response', async () => {
    const store = {
      append: async () => {
        throw new Error('disk');
      },
      listLatest: async () => [],
      listPage: async () => [],
    };
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore: new InMemoryAuthStore(),
        awaitWrite: true,
      }),
    );
    app.get('/info', (c) => c.text('info'));
    const res = await app.request('/info');
    expect(res.status).toBe(200);
    expect(parsedEvents(warn).some((e) => e['event'] === 'api_log.write.failed')).toBe(true);
  });

  it('omits the query string from path and the JSON line', async () => {
    const store = new InMemoryApiLogStore();
    await appWithRequestLog(store).request('/info?sig=secret&key=leak');
    const httpEvents = parsedEvents(warn).filter((e) => e['event'] === 'http.request');
    expect(httpEvents).toHaveLength(1);
    expect(httpEvents[0]?.['path']).toBe('/info');
    const raw = warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))[0];
    expect(raw).toBeDefined();
    expect(raw).not.toContain('?');
    expect(raw).not.toContain('sig');
    expect(raw).not.toContain('key');
    const rows = await store.listLatest(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.path).toBe('/info');
  });

  it('stores session authKind and accountId for a live bearer', async () => {
    const authStore = new InMemoryAuthStore();
    await authStore.createAccount({
      id: 'acc',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'v'.repeat(64),
      createdAt: 1,
      rulesAgreedAt: 1,
      isPlatform: false,
    });
    const account = await authStore.getAccount('acc');
    if (account === undefined) {
      throw new Error('missing account');
    }
    const minted = await issueSession(authStore, 1, account);
    const store = new InMemoryApiLogStore();
    const app = new Hono();
    app.use(
      '*',
      requestLog({
        apiLogStore: store,
        trustedProxies,
        authStore,
        awaitWrite: true,
        now: () => 1,
      }),
    );
    app.get('/info', (c) => c.text('info'));
    await app.request('/info', { headers: { authorization: `Bearer ${minted.token}` } });
    const rows = await store.listLatest(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.authKind).toBe('session');
    expect(rows[0]?.accountId).toBe('acc');
  });
});
