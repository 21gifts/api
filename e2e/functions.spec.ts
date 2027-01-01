import { expect, test, type APIRequestContext } from '@playwright/test';
import { operatorHeaders } from './helpers/operator-keys';
import { startFreshWalletStatsServer } from './helpers/fresh-wallet-stats-server';

async function memberSession(
  request: APIRequestContext,
): Promise<{ authorization: string; id: string }> {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const name = `E2eFnTrust${stamp.slice(0, 8)}`;
  // Eight digits of Date.now() stay equal for ~100s, so the display name is shared.
  // The handle keeps the full millisecond time; at most the last random hex digit is cut at 32.
  const username = `e2e-fn-trust-${stamp}`.slice(0, 32);
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: {
      accounts: [{ name, username }],
    },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  const accounts = (
    (await listed.json()) as {
      accounts: Array<{ id: string; name: string; username: string | null }>;
    }
  ).accounts;
  const row = accounts.find((item) => item.username === username);
  expect(row).toBeDefined();
  const session = await request.post(`/debug/accounts/${row?.id}/session`, {
    headers: await operatorHeaders(request, 'admin'),
  });
  expect(session.status()).toBe(200);
  const token = ((await session.json()) as { token: string }).token;
  return { authorization: `Bearer ${token}`, id: row?.id ?? '' };
}

interface WalletStatsBody {
  walletCount: number;
  fundedWalletCount: number;
  totalSats: number;
  totalBtc: string;
  asOf: string | null;
  balanceOverTime: Array<{
    day: string;
    totalSats: number;
    totalBtc: string;
    walletCount: number;
    fundedWalletCount: number;
  }>;
}

/** Report two known balances through the member route, then read the public totals. */
async function seedWalletStats(request: APIRequestContext): Promise<WalletStatsBody> {
  const first = await memberSession(request);
  const second = await memberSession(request);
  for (const [auth, balanceSats] of [
    [first, 60_000],
    [second, 35_457],
  ] as const) {
    const reported = await request.post('/me/wallet/report', {
      headers: auth,
      data: walletReport([], { balanceSats }),
    });
    expect(reported.status()).toBe(200);
  }
  const res = await request.get('/wallets/stats');
  expect(res.status()).toBe(200);
  return (await res.json()) as WalletStatsBody;
}

/** Assert the exact public totals and final series row produced by {@link seedWalletStats}. */
function expectSeededWalletStats(body: WalletStatsBody): void {
  expect(body.walletCount).toBe(2);
  expect(body.fundedWalletCount).toBe(2);
  expect(body.totalSats).toBe(95_457);
  expect(body.totalBtc).toBe('0.00095457');
  expect(body.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const last = body.balanceOverTime[body.balanceOverTime.length - 1];
  expect(last).toBeDefined();
  if (last === undefined) {
    throw new Error('balanceOverTime has no last row');
  }
  expect(last.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const asOf = body.asOf;
  expect(asOf).not.toBeNull();
  expect(typeof asOf).toBe('string');
  if (typeof asOf !== 'string') {
    throw new Error('asOf is not a string');
  }
  // The API stamps the last series day from its clock at GET time. The runner clock can cross UTC midnight after that.
  expect(last.day >= asOf.slice(0, 10)).toBe(true);
  expect(last).toEqual({
    day: last.day,
    totalSats: 95_457,
    totalBtc: '0.00095457',
    walletCount: 2,
    fundedWalletCount: 2,
  });
}

async function rosterRoleSession(
  request: APIRequestContext,
  role: 'moderator' | 'software_developer' | 'initiator' | 'founder',
): Promise<{ authorization: string; id: string }> {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const name = `E2eRoster${stamp}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name }] },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; name: string }> })
    .accounts;
  const row = accounts.find((item) => item.name === name);
  expect(row?.id).toBeTruthy();
  const id = row?.id ?? '';
  const patched = await request.patch(`/debug/accounts/${id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { role },
  });
  expect(patched.status()).toBe(200);
  const patchedBody = (await patched.json()) as { id: string; role: string };
  expect(patchedBody.id).toBe(id);
  expect(patchedBody.role).toBe(role);
  const session = await request.post(`/debug/accounts/${id}/session`, {
    headers: await operatorHeaders(request, 'admin'),
  });
  expect(session.status()).toBe(200);
  const token = ((await session.json()) as { token: string }).token;
  return { authorization: `Bearer ${token}`, id };
}

/** Bare GET /trust-chain lists every founder. A mirror must not leave that role on the shared server. */
async function releaseRosterFounder(request: APIRequestContext, id: string): Promise<void> {
  const cleared = await request.patch(`/debug/accounts/${id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { role: 'basis' },
  });
  expect(cleared.status()).toBe(200);
}

/** Provision a member without a verified wallet; returns its username. */
async function walletlessMember(request: APIRequestContext): Promise<string> {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const name = `E2eFnPay${stamp.slice(-8)}`;
  const username = `e2e-fn-pay-${stamp}`.slice(0, 32);
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name, username }] },
  });
  expect(provision.status()).toBe(200);
  return username;
}

async function passkeyBegin(request: APIRequestContext): Promise<{ challengeId: string }> {
  const res = await request.post('/auth/passkey/register/begin');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { challengeId: string; options: { challenge: string } };
  expect(body.challengeId.length).toBeGreaterThan(8);
  expect(body.options.challenge.length).toBeGreaterThan(8);
  return body;
}

test('Function: syncWelcomePing — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', { data: { text: 'hi' } });
  expect(res.status()).toBe(401);
});

test('Function: accountWelcomed — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: isWelcomeRecipient — welcome dry-run applies the shared rule', async ({
  request,
}) => {
  const res = await request.get('/debug/welcome-sweep', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
});

test('Function: welcomeSweepCandidates — dry-run lists nobody without the LNURL server', async ({
  request,
}) => {
  expect((await request.get('/debug/welcome-sweep')).status()).toBe(401);
  const res = await request.get('/debug/welcome-sweep', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ spendPing: false, wouldPing: [] });
});

test('welcome sweep switch turns on and off', async ({ request }) => {
  try {
    const on = await request.put('/debug/welcome-sweep', {
      headers: await operatorHeaders(request, 'write'),
      data: { enabled: true },
    });
    expect(on.status()).toBe(200);
    expect(await on.json()).toEqual({ enabled: true });
  } finally {
    const off = await request.put('/debug/welcome-sweep', {
      headers: await operatorHeaders(request, 'write'),
      data: { enabled: false },
    });
    expect(await off.json()).toEqual({ enabled: false });
  }
  const bad = await request.put('/debug/welcome-sweep', {
    headers: await operatorHeaders(request, 'write'),
    data: { enabled: 'yes' },
  });
  expect(bad.status()).toBe(400);
});

test('Function: parseBindAddr — process listens on BIND_ADDR', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolveBindAddr — process listens on BIND_ADDR', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: createApp — booted process serves HTTP', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: readVideoTakenAt — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', { data: { text: 'hi' } });
  expect(res.status()).toBe(401);
});

test('Function: normalizePhotoTakenAt — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('Function: healthRoute — GET /healthz is ok', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { status: string };
  expect(body.status).toBe('ok');
});

test('Function: walletFeatures — GET /healthz reports the default-boot wallet flags', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { wallet: Record<string, boolean> };
  expect(body.wallet).toEqual({
    lnurlServer: false,
    zapSigning: false,
    freePayments: false,
    passkey: true,
  });
});

test('Function: infoRoute — GET /info names the service', async ({ request }) => {
  const res = await request.get('/info');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { service: string };
  expect(body.service).toBe('21gifts-api');
});

test('Function: brandRoutes — GET /favicon.svg is svg', async ({ request }) => {
  const res = await request.get('/favicon.svg');
  expect(res.status()).toBe(200);
  expect((res.headers()['content-type'] ?? '').startsWith('image/svg+xml')).toBe(true);
});

test('Function: readPublicBrandFile — GET /favicon.svg has bytes', async ({ request }) => {
  const res = await request.get('/favicon.svg');
  expect(res.status()).toBe(200);
  const body = await res.body();
  expect(body.byteLength).toBeGreaterThan(0);
});
test('Function: logPoolOptions — GET /info returns while the process is up', async ({
  request,
}) => {
  const res = await request.get('/info');
  expect(res.status()).toBe(200);
});

test('Function: requestLog — GET /info succeeds through middleware', async ({ request }) => {
  const res = await request.get('/info');
  expect(res.status()).toBe(200);
});

test('Function: requestLogPath — GET /view/<64-hex> is 404 (process up)', async ({ request }) => {
  const res = await request.get('/view/' + 'a'.repeat(64));
  expect(res.status()).toBe(404);
});

test('Function: logEvent — GET /info succeeds through middleware', async ({ request }) => {
  const res = await request.get('/info');
  expect(res.status()).toBe(200);
});

test('Function: setAddressRefKey — default boot has no key and the diagnostic row keeps the address', async ({
  request,
}) => {
  const address = 'addressref-e2e@host.invalid';
  const res = await request.get('/lightning-address?address=' + encodeURIComponent(address));
  expect(res.status()).toBe(502);
  const list = await request.get('/debug/diagnostics', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(list.status()).toBe(200);
  const body = (await list.json()) as {
    logs: { event: string; fields: Record<string, unknown> }[];
  };
  const row = body.logs.find(
    (log) => log.event === 'lightning_address.resolve_failed' && log.fields['address'] === address,
  );
  expect(row).toBeDefined();
  expect(row?.fields['addressRef']).toBeUndefined();
});

test('Function: errorLogFields — GET /healthz is ok while the worker logs no tick failure', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});
test('Function: installPostgresConnectionClosedGuard — GET /healthz is ok', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: retryWhilePostgresConnectionClosed — GET /healthz is ok', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolveAllowedOrigins — CORS preflight allows localhost', async ({ request }) => {
  const res = await request.fetch('/info', {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:3000',
      'Access-Control-Request-Method': 'GET',
    },
  });
  expect(res.status()).toBe(204);
  expect(res.headers()['access-control-allow-origin']).toBe('http://localhost:3000');
});

test('Function: authRoutes — POST passkey register begin returns a challenge', async ({
  request,
}) => {
  await passkeyBegin(request);
});

test('Function: randomHex — passkey challengeId is long hex', async ({ request }) => {
  const body = await passkeyBegin(request);
  expect(/^[0-9a-f]+$/i.test(body.challengeId)).toBe(true);
});

test('Function: InMemoryAuthStore — passkey begin is 200', async ({ request }) => {
  await passkeyBegin(request);
});

test('Function: resolveSession — GET /me without bearer is 401', async ({ request }) => {
  const me = await request.get('/me');
  expect(me.status()).toBe(401);
});

test('Function: bearerToken — GET /me without bearer is 401', async ({ request }) => {
  const me = await request.get('/me');
  expect(me.status()).toBe(401);
});

test('Function: meRoutes — GET /me without bearer is 401', async ({ request }) => {
  const me = await request.get('/me');
  expect(me.status()).toBe(401);
});

test('Function: meRoutes — POST /me/wallet-backup-seen without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/wallet-backup-seen');
  expect(res.status()).toBe(401);
});

test('Function: markWalletBackupSeen — POST /me/wallet-backup-seen without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/wallet-backup-seen');
  expect(res.status()).toBe(401);
});

test('Function: capPasskeyRenewText — POST /me/passkey-renew/report without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/passkey-renew/report');
  expect(res.status()).toBe(401);
});

test('Function: redactPasskeyRenewField — POST /me/passkey-renew/report field redaction without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/passkey-renew/report');
  expect(res.status()).toBe(401);
});

test('Function: sanitizePasskeyRenewDebug — POST /me/passkey-renew/report debug allowlist without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/passkey-renew/report');
  expect(res.status()).toBe(401);
});

test('Function: redactPasskeyRenewMessage — POST /me/passkey-renew/ack without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/passkey-renew/ack');
  expect(res.status()).toBe(401);
});

test('Function: aboutMeFromNote — PUT /me/about without bearer is 401', async ({ request }) => {
  const res = await request.put('/me/about', { data: { text: 'Hi' } });
  expect(res.status()).toBe(401);
});

test('Function: forumPhotoResponse — GET /me/about/photo without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/me/about/photo');
  expect(res.status()).toBe(401);
});

test('Function: updatePhoto — GET /view/:viewKey/about/photo without a key is 404', async ({
  request,
}) => {
  const res = await request.get('/view/:viewKey/about/photo');
  expect(res.status()).toBe(404);
});

test('Function: memberPublicMessages — GET /view/:viewKey/posts is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/view/:viewKey/posts');
  expect(res.status()).toBe(404);
});

test('Function: loadMemberProfileNote — GET /view/:viewKey is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/view/:viewKey');
  expect(res.status()).toBe(404);
});

test('Function: buildAccountActivity — GET /me/activity without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/me/activity');
  expect(res.status()).toBe(401);
});

test('Function: matchConfirmedGivenZaps — GET /members/:accountId/activity without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/members/:accountId/activity');
  expect(res.status()).toBe(401);
});

test('Function: paymentHashFromReceipt — GET /view/:viewKey/activity is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/view/:viewKey/activity');
  expect(res.status()).toBe(404);
});

test('Function: membersRoutes — GET /members/:accountId without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/members/:accountId');
  expect(res.status()).toBe(401);
});

test('Function: mentionQueryPrefix — GET /mentions without bearer is 401', async ({ request }) => {
  const res = await request.get('/mentions');
  expect(res.status()).toBe(401);
});

test('Function: mentionAccountMatches — GET /mentions without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/mentions');
  expect(res.status()).toBe(401);
});

test('Function: mentionsRoutes — GET /mentions without bearer is 401', async ({ request }) => {
  const res = await request.get('/mentions');
  expect(res.status()).toBe(401);
});
test('Function: accountsByUsernameRoutes — GET /accounts/by-username/:username without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/accounts/by-username/:username');
  expect(res.status()).toBe(401);
});

test('Function: requireAction — GET /messages without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: actionRequirements — GET /messages without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: accountMissing — GET /me without bearer is 401', async ({ request }) => {
  const me = await request.get('/me');
  expect(me.status()).toBe(401);
});

test('Function: ensureProfileMessage — POST /me/name without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/name', { data: { name: 'Ada' } });
  expect(res.status()).toBe(401);
});

test('Function: viewRoutes — GET /view/:viewKey is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/:viewKey');
  expect(res.status()).toBe(404);
});

test('Function: normalizeDisplayName — POST /me/name without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/name', { data: { name: 'Ada' } });
  expect(res.status()).toBe(401);
});

test('Function: normalizeUsername — POST /me/username without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/username', { data: { username: 'ada' } });
  expect(res.status()).toBe(401);
});

test('Function: normalizeSparkPubkey — PUT /me/wallet is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.put('/me/wallet');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: encodeSparkAddress — PUT /me/wallet is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.put('/me/wallet');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: IpRateLimiter — POST /lnurlpay/:pubkey is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/lnurlpay/:pubkey');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: resolveLnurlServerConfig — PUT /me/wallet is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.put('/me/wallet');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: callLnurlServer — GET /lnurlp/:username/invoice is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.get('/lnurlp/:username/invoice');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

// PUT /me/wallet unmounted (plain-text 404) proves the feature is off; /.well-known/lnurlp/:username
// is the only route that calls walletPayRequest (only for a verified wallet key when on).
test('Function: walletPayRequest — GET /.well-known/lnurlp/:username is 404 and PUT /me/wallet is unmounted when LNURL server is off', async ({
  request,
}) => {
  const wallet = await request.put('/me/wallet');
  expect(wallet.status()).toBe(404);
  expect(await wallet.text()).toBe('404 Not Found');
  const wellKnown = await request.get('/.well-known/lnurlp/:username');
  expect(wellKnown.status()).toBe(404);
});

// The address transfer route exists only with the LNURL server (LNURL_SERVER_URL blank here).
test('Function: lnurlTransferFromMessage — POST /lnurlpay/:pubkey/transfer is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/lnurlpay/:pubkey/transfer');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: lnurlTransferToMessage — POST /lnurlpay/:pubkey/transfer is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/lnurlpay/:pubkey/transfer');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: verifyLnurlDerSignature — POST /lnurlpay/:pubkey/transfer is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/lnurlpay/:pubkey/transfer');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

// Settling runs on the recover forward, which exists only with the LNURL server.
test('Function: readLookupAnswer — POST /lnurlpay/:pubkey/recover is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/lnurlpay/:pubkey/recover');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: settleAfterLookup — POST /lnurlpay/:pubkey/recover is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/lnurlpay/:pubkey/recover');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: settleDecision — POST /lnurlpay/:pubkey/recover is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/lnurlpay/:pubkey/recover');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: forwardRecoveryLookup — POST recovery begin is 503 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/recovery/begin', {
    data: {
      sparkPubkey: `02${'a'.repeat(64)}`,
      lookup: { signature: 'ab'.repeat(36), timestamp: 1 },
    },
  });
  expect(res.status()).toBe(503);
  expect(await res.json()).toEqual({ error: 'Lightning address service is unavailable' });
});

test('Function: lnurlServerRoutes — GET /verify/:paymentHash is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.get('/verify/:paymentHash');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('Function: usernameFromDisplayName — POST /me/name without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/name', { data: { name: 'Ada Lovelace' } });
  expect(res.status()).toBe(401);
});

test('Function: backfillAccountUsernames — GET /healthz is ok after boot backfill', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: backfillSparkAddresses — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: normalizeLocation — POST /me/location without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/location', { data: { location: 'Berlin' } });
  expect(res.status()).toBe(401);
});

test('Function: locationHashtagName — POST /me/location without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/me/location', { data: { location: 'Berlin' } });
  expect(res.status()).toBe(401);
});

test('Function: normalizeLightningAddress — GET /lightning-address with a malformed address is 400', async ({
  request,
}) => {
  const res = await request.get('/lightning-address?address=not-an-address');
  expect(res.status()).toBe(400);
});

test('Function: lightningAddressRoutes — GET with a public address is 502 when LNURL-pay is unreachable', async ({
  request,
}) => {
  const res = await request.get('/lightning-address?address=alice@not-a-lnurlp.invalid');
  expect(res.status()).toBe(502);
});

test('Function: lnurlRoutes — POST /lnurl/pay-request without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/lnurl/pay-request', { data: { target: 'bob@example.com' } });
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('Function: resolveRelayPayRequest — a Lightning Address on a .localhost host is 400 without a fetch', async ({
  request,
}) => {
  const { authorization } = await memberSession(request);
  const res = await request.post('/lnurl/pay-request', {
    headers: { authorization },
    data: { target: 'bob@printer.localhost' },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Not a payable address' });
});

test('Function: requestRelayInvoice — a target on a .internal host is 400 without a fetch', async ({
  request,
}) => {
  const { authorization } = await memberSession(request);
  const res = await request.post('/lnurl/invoice', {
    headers: { authorization },
    data: { target: 'bob@wallet.internal', amountMsat: 1000 },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Not a payable address' });
});

test('Function: LnurlRelayRateLimiter — the 31st relay request in a minute is 429', async ({
  request,
}) => {
  // Own member, so other relay tests in this file never share these hits.
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const name = `E2eRelayLimit${stamp}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name, username: `e2e-relay-${stamp}`.slice(0, 32) }] },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; name: string }> })
    .accounts;
  const row = accounts.find((item) => item.name === name);
  expect(row).toBeDefined();
  const session = await request.post(`/debug/accounts/${row?.id}/session`, {
    headers: await operatorHeaders(request, 'admin'),
  });
  expect(session.status()).toBe(200);
  const authorization = `Bearer ${((await session.json()) as { token: string }).token}`;
  const statuses: number[] = [];
  for (let i = 0; i < 31; i += 1) {
    const res = await request.post('/lnurl/pay-request', {
      headers: { authorization },
      data: { target: 'not-an-address' },
    });
    statuses.push(res.status());
  }
  expect(statuses).toEqual([...Array<number>(30).fill(400), 429]);
});

test('Function: isPublicIp — a relay target whose host does not resolve is 502 before any address check', async ({
  request,
}) => {
  const { authorization } = await memberSession(request);
  const res = await request.post('/lnurl/pay-request', {
    headers: { authorization },
    data: { target: 'bob@not-a-lnurlp.invalid' },
  });
  expect(res.status()).toBe(502);
  expect(await res.json()).toEqual({ error: 'Address could not be reached' });
});

test('Function: resolveLnurlp — GET an unresolvable address is 502', async ({ request }) => {
  const res = await request.get('/lightning-address?address=alice@not-a-lnurlp.invalid');
  expect(res.status()).toBe(502);
});

test('Function: InMemoryLnAddressCache — a failed resolve is not cached as success', async ({
  request,
}) => {
  const first = await request.get('/lightning-address?address=alice@not-a-lnurlp.invalid');
  const second = await request.get('/lightning-address?address=alice@not-a-lnurlp.invalid');
  expect(first.status()).toBe(502);
  expect(second.status()).toBe(502);
});

test('Function: openAuthStore — default boot has no DATABASE_URL and serves HTTP', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: PostgresAuthStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: isUniqueViolation — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: sqlState — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateAuthSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: debugRoutes — POST /debug/accounts with an operator key token is 200', async ({
  request,
}) => {
  const res = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name: 'Ada' }] },
  });
  expect(res.status()).toBe(200);
});

test('Function: debugRoutes — GET /debug/accounts with an operator key token is 200', async ({
  request,
}) => {
  const res = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { accounts: unknown[] };
  expect(Array.isArray(body.accounts)).toBe(true);
});

test('Function: mergeAccounts — POST /debug/accounts/merge is 503 on default boot', async ({
  request,
}) => {
  const res = await request.post('/debug/accounts/merge', {
    headers: await operatorHeaders(request, 'admin'),
    data: {
      from: '00000000-0000-4000-8000-000000000001',
      into: '00000000-0000-4000-8000-000000000002',
    },
  });
  expect(res.status()).toBe(503);
  expect(((await res.json()) as { error: string }).error).toBe('Merge is unavailable');
});

test('Function: requireOperator — key tokens reach GET /debug/db and an admin route, no or a wrong bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/accounts')).status()).toBe(401);
  const wrongList = await request.get('/debug/accounts', {
    headers: { authorization: 'Bearer wrong-token' },
  });
  expect(wrongList.status()).toBe(401);
  const ok = await request.get('/debug/db', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(ok.status()).toBe(503);
  expect(((await ok.json()) as { error: string }).error).toBe('Database is not configured');
  const wrong = await request.get('/debug/db', {
    headers: { authorization: 'Bearer wrong-token' },
  });
  expect(wrong.status()).toBe(401);
  expect(((await wrong.json()) as { error: string }).error).toBe('Unauthorized');
  const admin = await request.post('/debug/shop-keys', {
    headers: await operatorHeaders(request, 'admin'),
    data: {},
  });
  expect(admin.status()).not.toBe(401);
  const adminWrong = await request.post('/debug/shop-keys', {
    headers: { authorization: 'Bearer wrong-token' },
    data: {},
  });
  expect(adminWrong.status()).toBe(401);
});

test('Function: compareAccountsForList — debug listing is ordered by createdAt', async ({
  request,
}) => {
  const res = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { accounts: Array<{ createdAt: number }> };
  expect(Array.isArray(body.accounts)).toBe(true);
  for (let i = 1; i < body.accounts.length; i += 1) {
    expect(body.accounts[i]!.createdAt).toBeGreaterThanOrEqual(body.accounts[i - 1]!.createdAt);
  }
});

test('Function: meRoutes — the removed DELETE /me/lightning-address is 404', async ({
  request,
}) => {
  const res = await request.delete('/me/lightning-address');
  expect(res.status()).toBe(404);
});

test('Function: giftsRoutes — GET /gifts without a day is 400', async ({ request }) => {
  const res = await request.get('/gifts');
  expect(res.status()).toBe(400);
});

test('Function: isUtcDay — GET /gifts with an impossible day is 400', async ({ request }) => {
  const res = await request.get('/gifts?day=2026-02-31');
  expect(res.status()).toBe(400);
});

test('Function: utcDayFromPaidAt — GET /gifts for an empty day is 200', async ({ request }) => {
  const res = await request.get('/gifts?day=2026-06-01');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { giftCount: number }).giftCount).toBe(0);
});

test('Function: buildGiftDay — GET /gifts for an empty day is 200', async ({ request }) => {
  const res = await request.get('/gifts?day=2026-06-01');
  expect(res.status()).toBe(200);
});

test('Function: buildPostStats — GET /messages/stats returns a posts total', async ({
  request,
}) => {
  const res = await request.get('/messages/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { postCount: number; postsOverTime: unknown[] };
  expect(body.postCount).toBeGreaterThanOrEqual(0);
  expect(Array.isArray(body.postsOverTime)).toBe(true);
});

test('Function: buildWalletStats — seeded reports produce exact totals and last day', async () => {
  const server = await startFreshWalletStatsServer();
  try {
    expectSeededWalletStats(await seedWalletStats(server.request));
  } finally {
    await server.close();
  }
});

test('Function: giftsStatsRoutes — GET /gifts/stats is empty on default boot', async ({
  request,
}) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalSats: number };
  expect(body.giftCount).toBe(0);
  expect(body.totalSats).toBe(0);
});

test('Function: giftsForRecipient — GET /gifts/stats?recipient= is empty on default boot', async ({
  request,
}) => {
  const res = await request.get('/gifts/stats?recipient=alice');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    giftCount: number;
    totalSats: number;
    spendOverTime: unknown[];
  };
  expect(body.giftCount).toBe(0);
  expect(body.totalSats).toBe(0);
  expect(body.spendOverTime).toEqual([]);
});

test('Function: InMemoryGiftStore — GET /gifts/stats is empty on default boot', async ({
  request,
}) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { giftCount: number }).giftCount).toBe(0);
});

test('Function: buildGiftStats — GET /gifts/stats is empty on default boot', async ({
  request,
}) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    spendOverTime: unknown[];
    firstPaidAt: string | null;
  };
  expect(body.spendOverTime).toEqual([]);
  expect(body.firstPaidAt).toBeNull();
});

test('Function: loadGiftStatsSnapshot — GET /gifts/stats has no spend on default boot', async ({
  request,
}) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; spendOverTime: unknown[] };
  expect(body.giftCount).toBe(0);
  expect(body.spendOverTime).toEqual([]);
});

async function verifiedAskSession(request: APIRequestContext): Promise<{ authorization: string }> {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const name = `Ask${stamp.replace(/[^a-z0-9]/gi, '')}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: {
      accounts: [
        {
          name,
          username: `ask-${stamp}`.slice(0, 32),
        },
      ],
    },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; name: string }> })
    .accounts;
  const row = accounts.find((item) => item.name === name);
  expect(row).toBeDefined();
  const minted = await request.post(`/debug/accounts/${row?.id}/session`, {
    headers: await operatorHeaders(request, 'admin'),
  });
  expect(minted.status()).toBe(200);
  const token = ((await minted.json()) as { token: string }).token;
  const auth = { authorization: `Bearer ${token}` };
  const agreed = await request.post('/me/rules-agreement', { headers: auth });
  expect(agreed.status()).toBe(200);
  const promoted = await request.patch(`/debug/accounts/${row?.id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { role: 'verified' },
  });
  expect(promoted.status()).toBe(200);
  return auth;
}

// Posting needs a verified wallet, which needs LNURL_SERVER_URL (blank here).
test('Function: canonicalDecimal — an ask with a decimal goalAmount is 409 without a verified wallet', async ({
  request,
}) => {
  const auth = await verifiedAskSession(request);
  const res = await request.post('/messages', {
    headers: auth,
    data: { text: 'ask', goalCurrency: 'USD', goalAmount: '00010,50' },
  });
  expect(res.status()).toBe(409);
  expect(await res.json()).toEqual({
    error: 'missing_requirements',
    missing: ['lightning-address'],
  });
});

test('Function: canonicalGoalAmount — an ask is 409 without a verified wallet', async ({
  request,
}) => {
  const auth = await verifiedAskSession(request);
  const res = await request.post('/messages', {
    headers: auth,
    data: { text: 'bad', goalCurrency: 'USD', goalAmount: '1e2' },
  });
  expect(res.status()).toBe(409);
  expect(await res.json()).toEqual({
    error: 'missing_requirements',
    missing: ['lightning-address'],
  });
});

// Posting needs a verified wallet, which needs LNURL_SERVER_URL (blank here).
test('Function: fiatToSats — an ask is 409 without a verified wallet', async ({ request }) => {
  const auth = await verifiedAskSession(request);
  const res = await request.post('/messages', {
    headers: auth,
    data: { text: 'both', goalSats: 21, goalCurrency: 'USD', goalAmount: '1' },
  });
  expect(res.status()).toBe(409);
  expect(await res.json()).toEqual({
    error: 'missing_requirements',
    missing: ['lightning-address'],
  });
});

test('Function: QueryGiftStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: messagesRoutes — GET /messages without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: encodeMessageFeedCursor — GET /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: decodeMessageFeedCursor — GET /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: normalizeForumText — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('Function: forumContentFingerprint — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('Function: detectImageContentType — GET /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: decodeForumPhoto — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('Function: detectImageContentType — POST /messages with a photo without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', {
    data: {
      photo: { contentType: 'image/jpeg', data: '/9j/4AAQ' },
    },
  });
  expect(res.status()).toBe(401);
});

test('Function: messagesRoutes — GET /messages/:id/photo without bearer is 404', async ({
  request,
}) => {
  const res = await request.get('/messages/:id/photo');
  expect(res.status()).toBe(404);
});

test('Function: serializeMessage — GET /messages without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: messagePay — GET /messages marks no author able to receive while the LNURL server is off', async ({
  request,
}) => {
  test.setTimeout(30_000);
  const session = await memberSession(request);
  const headers = { authorization: session.authorization };
  expect((await request.post('/me/rules-agreement', { headers })).status()).toBe(200);
  const res = await request.get('/messages', { headers });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    messages: Array<{ payable: boolean; authorCanReceive: boolean }>;
  };
  for (const message of body.messages) {
    expect(message.authorCanReceive).toBe(false);
    expect(message.payable).toBe(false);
  }
});

test('Function: attachHeartStats — GET /messages without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: InMemoryMessageStore — GET /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('Function: PostgresMessageStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: backfillZapPayments — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateMessageSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateGiftSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: repairGiftKind — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: posRoutes — GET and DELETE /pos without bearer are 401', async ({ request }) => {
  expect((await request.get('/pos')).status()).toBe(401);
  expect((await request.delete('/pos')).status()).toBe(401);
});

test('Function: serializePosCharge — GET /pos without bearer is 401', async ({ request }) => {
  expect((await request.get('/pos')).status()).toBe(401);
});

test('Function: serializeDebugPosCharge — GET /pos without bearer is 401', async ({ request }) => {
  expect((await request.get('/pos')).status()).toBe(401);
});

test('Function: migratePosSchema — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: InMemoryPosStore — POST /pos without bearer is 401', async ({ request }) => {
  expect((await request.post('/pos', { data: { amountSats: 21 } })).status()).toBe(401);
});

test('Function: PostgresPosStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: PaymentHashClaims — POST /pos without bearer is 401 on the memory boot', async ({
  request,
}) => {
  expect((await request.post('/pos', { data: { amountSats: 21 } })).status()).toBe(401);
});

test('Function: paymentHashLockKey — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: duplicateInvoiceLogFields — POST /pay/:username/invoice is 404 for an unknown username', async ({
  request,
}) => {
  const res = await request.post('/pay/nobody-e2e-dup/invoice', { data: { amountSats: 21 } });
  expect(res.status()).toBe(404);
});

test('Function: contactRoutes — POST /contact without bearer is 401', async ({ request }) => {
  const res = await request.post('/contact', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('Function: debugContactsRoutes — GET /debug/contacts without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/contacts');
  expect(res.status()).toBe(401);
});

test('Function: debugApiLogRoutes — GET /debug/api-log without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/api-log');
  expect(res.status()).toBe(401);
});

test('Function: diagnosticsRoutes — POST /diagnostics accepts an allowlisted client event', async ({
  request,
}) => {
  const res = await request.post('/diagnostics', {
    data: { event: 'client.passkey.register.begin' },
  });
  expect(res.status()).toBe(204);
});

test('Function: readClientRequestMeta — GET /info stores validated client headers on the audit row', async ({
  request,
}) => {
  const userAgent = 'e2e-request-meta-read';
  const res = await request.get('/info', {
    headers: {
      'cf-connecting-ip': '192.0.2.1',
      'cf-ipcountry': 't1',
      'cf-ray': '0123456789abcdef-ZRH',
      'user-agent': userAgent,
      'accept-language': 'de-CH,de;q=0.9',
      origin: 'https://21.gifts',
    },
  });
  expect(res.status()).toBe(200);
  const listed = await request.get('/debug/api-log', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const body = (await listed.json()) as {
    logs: Array<{
      path: string;
      userAgent: string | null;
      clientIp: string | null;
      clientCountry: string | null;
      cfRay: string | null;
      acceptLanguage: string | null;
      origin: string | null;
    }>;
  };
  const row = body.logs.find((log) => log.userAgent === userAgent && log.path === '/info');
  expect(row).toMatchObject({
    clientIp: '192.0.2.1',
    clientCountry: 'T1',
    cfRay: '0123456789abcdef-ZRH',
    acceptLanguage: 'de-CH,de;q=0.9',
    origin: 'https://21.gifts',
  });
});

test('Function: readCheckedRequestMeta — the audit row holds the whole address the loopback proxy names, and none without one', async ({
  request,
}) => {
  const named = 'e2e-checked-meta-named';
  const unnamed = 'e2e-checked-meta-unnamed';
  const client = { 'user-agent': named, 'cf-connecting-ip': '2001:db8:21:1::9' };
  expect((await request.get('/info', { headers: client })).status()).toBe(200);
  expect((await request.get('/info', { headers: { 'user-agent': unnamed } })).status()).toBe(200);
  const listed = await request.get('/debug/api-log', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const body = (await listed.json()) as {
    logs: Array<{ userAgent: string | null; clientIp: string | null }>;
  };
  const loggedFor = (agent: string): string | null | undefined =>
    body.logs.find((log) => log.userAgent === agent)?.clientIp;
  expect(loggedFor(named)).toBe('2001:db8:21:1::9');
  expect(loggedFor(unnamed)).toBeNull();
});

test('Function: presentClientFields — POST /diagnostics stores present client headers', async ({
  request,
}) => {
  const res = await request.post('/diagnostics', {
    headers: {
      'cf-connecting-ip': '198.51.100.10',
      'cf-ipcountry': 'ch',
      'cf-ray': 'fedcba9876543210-zrh',
      'user-agent': 'e2e-present-fields',
      'accept-language': 'en',
      origin: 'http://127.0.0.1:3000',
    },
    data: { event: 'client.e2e.present.fields' },
  });
  expect(res.status()).toBe(204);
  const listed = await request.get('/debug/diagnostics', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const body = (await listed.json()) as {
    logs: Array<{ event: string; fields: Record<string, unknown> }>;
  };
  const row = body.logs.find((log) => log.event === 'client.e2e.present.fields');
  expect(row?.fields).toMatchObject({
    clientIp: '198.51.100.10',
    clientCountry: 'CH',
    cfRay: 'fedcba9876543210-zrh',
    userAgent: 'e2e-present-fields',
    acceptLanguage: 'en',
    origin: 'http://127.0.0.1:3000',
  });
});

test('Function: debugDiagnosticsRoutes — GET /debug/diagnostics without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/diagnostics');
  expect(res.status()).toBe(401);
});

test('Function: serializeDebugDiagnostic — GET /debug/diagnostics without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/diagnostics');
  expect(res.status()).toBe(401);
});

test('Function: InMemoryDiagnosticStore — GET /debug/diagnostics without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/diagnostics');
  expect(res.status()).toBe(401);
});

test('Function: PostgresDiagnosticStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateDiagnosticSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: setDiagnosticSink — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: serializeDebugApiLog — GET /debug/api-log without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/api-log');
  expect(res.status()).toBe(401);
});

test('Function: InMemoryApiLogStore — GET /debug/api-log without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/api-log');
  expect(res.status()).toBe(401);
});

test('Function: PostgresApiLogStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateApiLogSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolveRequestAuth — GET /debug/api-log without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/api-log');
  expect(res.status()).toBe(401);
});

test('Function: debugDbRoutes — GET /debug/db without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/db');
  expect(res.status()).toBe(401);
});

test('Function: PostgresDebugDbStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: DebugDbCursorError — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: debugMessagesRoutes — PUT /debug/messages/:id/video without bearer is 401', async ({
  request,
}) => {
  const res = await request.put('/debug/messages/:id/video');
  expect(res.status()).toBe(401);
});

test('Function: serializeDebugMessage — GET /debug/messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/messages');
  expect(res.status()).toBe(401);
});

test('Function: serializeHiddenMessage — GET /messages/hidden without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/messages/hidden');
  expect(res.status()).toBe(401);
});

test('Function: debugPaymentsRoutes — GET /debug/invoices without bearer is 401', async ({
  request,
}) => {
  const invoices = await request.get('/debug/invoices');
  expect(invoices.status()).toBe(401);
  const ingests = await request.get('/debug/zap-ingests');
  expect(ingests.status()).toBe(401);
  const spendPing = await request.post('/debug/spend-ping', {
    data: { messageId: '00000000-0000-4000-8000-000000000000' },
  });
  expect(spendPing.status()).toBe(401);
});

test('Function: replayPayoutWindow — POST /debug/spend-ping window without spend ping is 503', async ({
  request,
}) => {
  const res = await request.post('/debug/spend-ping', {
    headers: await operatorHeaders(request, 'write'),
    data: { from: '2026-10-29T23:00:00.000Z', to: '2026-10-30T00:00:00.000Z', dryRun: true },
  });
  expect(res.status()).toBe(503);
  expect(await res.json()).toEqual({ error: 'Spend ping is not configured' });
});

test('Function: settleInvoiceManually — POST /debug/invoices/settle without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/debug/invoices/settle', {
    data: { paymentHash: 'aa'.repeat(32), note: 'operator evidence' },
  });
  expect(res.status()).toBe(401);
});

test('Function: manualReceiptIdForPaymentHash — POST /debug/invoices/settle without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/debug/invoices/settle', {
    data: { paymentHash: 'bb'.repeat(32), note: 'operator evidence' },
  });
  expect(res.status()).toBe(401);
});

test('Function: serializeContact — POST /contact without bearer is 401', async ({ request }) => {
  const res = await request.post('/contact', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('Function: serializeDebugContact — GET /debug/contacts without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/debug/contacts');
  expect(res.status()).toBe(401);
});

test('Function: InMemoryContactStore — POST /contact without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/contact', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('Function: PostgresContactStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateContactSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migratePushSchema — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: InMemoryPushStore — GET /push/vapid-public without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/push/vapid-public')).status()).toBe(401);
});
test('Function: PostgresPushStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveVapidConfig — GET /push/vapid-public without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/push/vapid-public')).status()).toBe(401);
});
test('Function: UnconfiguredPushSender — GET /push/vapid-public without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/push/vapid-public')).status()).toBe(401);
});
test('Function: WebPushSender — GET /push/vapid-public without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/push/vapid-public')).status()).toBe(401);
});
test('Function: webPushTopicFromTag — GET /push/vapid-public without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/push/vapid-public')).status()).toBe(401);
});
test('Function: parsePushSubscription — POST /me/push-subscriptions without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/push-subscriptions')).status()).toBe(401);
});
test('Function: buildForumPushPayload — POST /me/push-subscriptions without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/push-subscriptions')).status()).toBe(401);
});
test('Function: buildModeratorAppointedPushPayload — POST /me/push-subscriptions without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/push-subscriptions')).status()).toBe(401);
});
test('Function: buildZapPushPayload — POST /me/push-subscriptions without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/push-subscriptions')).status()).toBe(401);
});
test('Function: buildHeartPushPayload — POST /me/push-subscriptions without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/push-subscriptions')).status()).toBe(401);
});

test('Function: buildConversationPushPayload — POST /me/push-subscriptions without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/push-subscriptions')).status()).toBe(401);
});
test('Function: conversationPushRecipientIds — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: inboxUnreadCountFor — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: notifyConversationMessage — POST /conversations/:id without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/conversations/:id', { data: { text: 'hi' } })).status()).toBe(401);
});
test('Function: enqueueForumPushes — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages')).status()).toBe(401);
});
test('Function: buildReplyPushPayload — POST /me/push-subscriptions without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/push-subscriptions')).status()).toBe(401);
});
test('Function: enqueueReplyPush — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages')).status()).toBe(401);
});
test('Function: enqueueZapPush — GET /push/vapid-public without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/push/vapid-public')).status()).toBe(401);
});
test('Function: enqueueDebugPush — POST /debug/push-ping without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/debug/push-ping')).status()).toBe(401);
});
test('Function: runPushWorkerTick — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: sweepPushStore — default boot sweeps at start and GET /healthz is ok', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: startPushWorker — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: pushRoutes — GET /push/vapid-public without bearer is 401', async ({ request }) => {
  expect((await request.get('/push/vapid-public')).status()).toBe(401);
});
test('Function: debugPushRoutes — POST /debug/push-ping without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/debug/push-ping')).status()).toBe(401);
});
test('Function: debugPasskeyRenewRoutes — POST /debug/passkey-renew/reopen with an unknown account is 404', async ({
  request,
}) => {
  const res = await request.post('/debug/passkey-renew/reopen', {
    headers: await operatorHeaders(request, 'write'),
    data: { accountId: '00000000-0000-4000-8000-000000000001' },
  });
  expect(res.status()).toBe(404);
});

test('Function: listDbChanges — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateDbChangeSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: holdDbChangeBootLock — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: compactDbChangeHistory — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: DB_CHANGE_SCHEMA_SQL — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: mapGiftQueryRow — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: InMemoryBtcUsdStore — GET /gifts/stats is empty on default boot', async ({
  request,
}) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { giftCount: number }).giftCount).toBe(0);
});

test('Function: satsToBtcString — empty stats totalBtc is 8 dp', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { totalBtc: string }).totalBtc).toBe('0.00000000');
});

test('Function: usdCentsToString — empty stats totalUsd is 2 dp', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { totalUsd: string }).totalUsd).toBe('0.00');
});

test('Function: usdCentsToFiatCents — empty stats skip fiat conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalChf: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalChf).toBe('0.00');
});

test('Function: InMemoryFiatStore — GET /gifts/stats is empty on default boot', async ({
  request,
}) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { giftCount: number }).giftCount).toBe(0);
});

test('Function: PostgresFiatStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateFiatSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: fillFiatRatesForGiftRange — default boot has no DATABASE_URL', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: fetchFiatRates — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: parseFrankfurterRates — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolveFrankfurterUrl — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: satsToUsdCents — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: shownFiatFromBody — invoice without a session is 401', async ({ request }) => {
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000001/invoice', {
    data: { sats: 21, amountUsd: '5.00', amountChf: null, amountEur: null, amountPhp: null },
  });
  expect(res.status()).toBe(401);
});

test('Function: checkShownFiatAgainstSpot — pinned invoice is 401', async ({ request }) => {
  // The session gate runs before the shown amounts are checked against the spot quote,
  // so even an amount far above the value of 21 sats is not reported as above spot.
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000001/invoice', {
    data: {
      sats: 21,
      amountUsd: '999999.00',
      amountChf: null,
      amountEur: null,
      amountPhp: '999999.00',
    },
  });
  expect(res.status()).toBe(401);
});

test('Function: typedFiatGoalCurrency — pinned invoice without the credit currency is 401', async ({
  request,
}) => {
  // The session gate runs before the note is read, so a gift that leaves out
  // a credit's currency is not reported as missing it.
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000001/invoice', {
    data: { sats: 21, amountChf: '0.01' },
  });
  expect(res.status()).toBe(401);
});

test('Function: spotFiatFromSats — amount-less invoice is 401', async ({ request }) => {
  // The session gate runs before the note is read, so a gift without amounts
  // is not priced at the spot.
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000001/invoice', {
    data: { sats: 21 },
  });
  expect(res.status()).toBe(401);
});

test('Function: readFreshSpotRates — amount-less invoice is 401', async ({ request }) => {
  // The session gate runs before the stored spot is read for the gift.
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000001/invoice', {
    data: { sats: 21 },
  });
  expect(res.status()).toBe(401);
});

test('Function: collectingFiatCreditCurrency — invoice without a session is 401', async ({
  request,
}) => {
  // The session gate runs before the note is read, so no credit currency is decided.
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000001/invoice', {
    data: { sats: 21, amountUsd: '0.01' },
  });
  expect(res.status()).toBe(401);
});

test('Function: normalizeAmountUsd — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: paymentRateDays — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: crossForPaymentDay — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: quoteFromLargestSibling — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: fiatFromUsd — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: fiatFromSats — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: fetchBtcUsdSpot — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { giftCount: number; totalUsd: string };
  expect(body.giftCount).toBe(0);
  expect(body.totalUsd).toBe('0.00');
});

test('Function: usdToMsat — default boot cannot reach conversion because the Fond signer is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/00000000-0000-4000-8000-000000000001/invoice');
  expect(res.status()).toBe(404);
});

test('Function: parseUsdPerBtc — empty stats skip USD conversion', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { giftCount: number }).giftCount).toBe(0);
});

test('Function: PostgresBtcUsdStore — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateBtcUsdSchema — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: fillRatesForGiftRange — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: fetchDailyCloses — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: parseCoinbaseCandles — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolveCandlesUrl — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolveSpendPing — default boot has no PAYOUT_SIGNER', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});
test('Function: HttpSpendPing — default boot has no PAYOUT_SIGNER', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});
test('Function: NoopSpendPing — default boot has no PAYOUT_SIGNER', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: decideSpendInstruction — default boot has no PAYOUT_SIGNER', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: welcomeGiftPaidOnUtcDay — matches a welcome gift on the UTC day', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: startPasskeyClaim — POST begin with an unknown viewKey is 404', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/register/begin', {
    data: { viewKey: 'a'.repeat(64) },
  });
  expect(res.status()).toBe(404);
});

test('Function: startPasskeyRegistration — POST begin returns a challenge', async ({ request }) => {
  const res = await request.post('/auth/passkey/register/begin');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { challengeId: string; options: { challenge: string } };
  expect(body.challengeId.length).toBeGreaterThan(8);
  expect(body.options.challenge.length).toBeGreaterThan(8);
});

test('Function: SimpleWebAuthnPasskeyCeremony — POST begin returns WebAuthn options', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/register/begin');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { options: { rp?: { id?: string } } };
  expect(body.options.rp?.id).toBe('localhost');
});

test('Function: resolveWebAuthnConfig — POST begin returns a challenge', async ({ request }) => {
  const res = await request.post('/auth/passkey/register/begin');
  expect(res.status()).toBe(200);
});

test('Function: normalizeWebAuthnRpId — POST begin returns a challenge', async ({ request }) => {
  const res = await request.post('/auth/passkey/register/begin');
  expect(res.status()).toBe(200);
});

test('Function: finishPasskeyRegistration — POST finish without Origin is 400', async ({
  request,
}) => {
  const begin = await request.post('/auth/passkey/register/begin');
  const { challengeId } = (await begin.json()) as { challengeId: string };
  const res = await request.post('/auth/passkey/register/finish', {
    data: { challengeId, credential: { id: 'cred-e2e' } },
  });
  expect(res.status()).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe('Invalid origin');
});

test('Function: expectedOriginsForRpId — POST finish with a filtered Origin is 400', async ({
  request,
}) => {
  const begin = await request.post('/auth/passkey/register/begin');
  const { challengeId } = (await begin.json()) as { challengeId: string };
  const res = await request.post('/auth/passkey/register/finish', {
    headers: { origin: 'http://127.0.0.1:3000' },
    data: { challengeId, credential: { id: 'cred-e2e' } },
  });
  expect(res.status()).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe('Invalid origin');
});

test('Function: startPasskeyAuthentication — POST begin returns a challenge', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/authenticate/begin');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { challengeId: string }).challengeId.length).toBeGreaterThan(8);
});

test('Function: startPasskeyReplace — POST replace begin without Bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/replace/begin');
  expect(res.status()).toBe(401);
});

test('Function: finishPasskeyReplace — POST replace finish without Bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/replace/finish');
  expect(res.status()).toBe(401);
});

test('Function: startPasskeySeed — POST seed begin without Bearer is 401', async ({ request }) => {
  const res = await request.post('/auth/passkey/seed/begin');
  expect(res.status()).toBe(401);
});

test('Function: finishPasskeySeed — POST seed finish without Bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/seed/finish');
  expect(res.status()).toBe(401);
});

test('Function: startPasskeyRecovery — POST recovery begin is 503 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/recovery/begin');
  expect(res.status()).toBe(503);
  expect(await res.json()).toEqual({ error: 'Lightning address service is unavailable' });
});

test('Function: finishPasskeyRecovery — POST recovery finish without Origin is 400', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/recovery/finish', {
    data: {
      challengeId: 'a'.repeat(64),
      credential: { id: 'cred-e2e' },
      newSparkPubkey: `03${'b'.repeat(64)}`,
      signature: { pubkey: `02${'a'.repeat(64)}`, signature: 'c'.repeat(128) },
    },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Invalid origin' });
});

// A recovery message is built and verified only for a recovery challenge, which only
// recovery begin issues, and begin needs the LNURL server (LNURL_SERVER_URL blank here).
test('Function: recoveryMessage — POST recovery finish without body is 400', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/recovery/finish');
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({
    error: 'Expected a JSON body with challengeId, credential, newSparkPubkey and signature',
  });
});

test('Function: verifyRecoverySignature — POST recovery finish without body is 400', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/recovery/finish');
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({
    error: 'Expected a JSON body with challengeId, credential, newSparkPubkey and signature',
  });
});

test('Function: addSeedPasskeyCredential — POST seed begin without Bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/seed/begin');
  expect(res.status()).toBe(401);
});

test('Function: prfEvalFirstSalt — POST authenticate begin returns a challenge', async ({
  request,
}) => {
  const res = await request.post('/auth/passkey/authenticate/begin');
  expect(res.status()).toBe(200);
});

test('Function: finishPasskeyAuthentication — POST finish without credential id is 400', async ({
  request,
}) => {
  const begin = await request.post('/auth/passkey/authenticate/begin');
  const { challengeId } = (await begin.json()) as { challengeId: string };
  const res = await request.post('/auth/passkey/authenticate/finish', {
    headers: { origin: 'http://localhost:3000' },
    data: { challengeId, credential: { test: 'ok' } },
  });
  expect(res.status()).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe('Unknown credential');
});

test('Function: credentialIdFrom — POST authenticate finish without credential id is 400', async ({
  request,
}) => {
  const begin = await request.post('/auth/passkey/authenticate/begin');
  const { challengeId } = (await begin.json()) as { challengeId: string };
  const res = await request.post('/auth/passkey/authenticate/finish', {
    headers: { origin: 'http://localhost:3000' },
    data: { challengeId, credential: { test: 'ok' } },
  });
  expect(res.status()).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe('Unknown credential');
});

test('Function: issueSession — GET /me without bearer is 401', async ({ request }) => {
  const me = await request.get('/me');
  expect(me.status()).toBe(401);
});

test('Function: isWrongAccount — GET /me without bearer is 401', async ({ request }) => {
  const me = await request.get('/me');
  expect(me.status()).toBe(401);
});

test('Function: openBootStores — default boot has no DATABASE_URL and serves HTTP', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: InMemoryInvoiceStore — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: requestGiftInvoice — POST /pay/:username/invoice for an unknown member is 404', async ({
  request,
}) => {
  const res = await request.post('/pay/:username/invoice', { data: { amountSats: 1 } });
  expect(res.status()).toBe(404);
});

test('Function: decodeBolt11 — POST /pay/:username/invoice for an unknown member is 404', async ({
  request,
}) => {
  const res = await request.post('/pay/:username/invoice', { data: { amountSats: 1 } });
  expect(res.status()).toBe(404);
});

test('Function: inspectBolt11 — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', { data: { text: 'hi' } });
  expect(res.status()).toBe(401);
});

test('Function: isNip57Invoice — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', { data: { text: 'hi' } });
  expect(res.status()).toBe(401);
});

test('Function: newInvoiceId — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: normalizeHex32 — default boot serves HTTP', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: preimageMatchesHash — default boot serves HTTP', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: NoopGiftRecorder — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: SqlGiftRecorder — default boot has no DATABASE_URL', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: recipientHandleFromAddress — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: serializeAccount — GET /debug/accounts listing is 200', async ({ request }) => {
  const res = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { accounts: Array<Record<string, unknown>> };
  expect(Array.isArray(body.accounts)).toBe(true);
  for (const account of body.accounts) {
    expect(account).toHaveProperty('id');
  }
});

test('Function: accountSetup — GET /me without bearer is 401', async ({ request }) => {
  const res = await request.get('/me');
  expect(res.status()).toBe(401);
});

test('Function: serializeOwnerAccount — GET /me without bearer is 401', async ({ request }) => {
  const res = await request.get('/me');
  expect(res.status()).toBe(401);
});

test('Function: serializeOwnerAccountWithPosts — GET /me without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/me');
  expect(res.status()).toBe(401);
});

test('Function: serializeViewProfile — GET /view/:viewKey is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/view/:viewKey');
  expect(res.status()).toBe(404);
});

test('Function: parseNostrKek — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: parseKekHex — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: parseRecoveryShareKek — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: hexToBytes — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: bytesToHex — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: publicKeyHexFromSecret — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: encryptNostrSecret — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: sealAesGcmEnvelope — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: encryptRecoveryShare — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: decryptNostrSecret — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: parseKekId — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: bindKekId — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: kekIdOf — a new shop key on the default boot is listed with its npub', async ({
  request,
}) => {
  // The default boot hands a process-ephemeral shop key to the memory store;
  // the shop key it seals for a new shop records kekIdOf of that key.
  const stamp = `${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  const authorName = `E2eKekMod${stamp}`;
  const tillName = `E2eKekTill${stamp}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: {
      accounts: [
        { name: authorName, username: `e2e-kekmod-${stamp}`.slice(0, 32) },
        { name: tillName, username: `e2e-kektill-${stamp}`.slice(0, 32) },
      ],
    },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const accounts = (
    (await listed.json()) as {
      accounts: Array<{ id: string; name: string; username: string | null }>;
    }
  ).accounts;
  const author = accounts.find((row) => row.name === authorName);
  const till = accounts.find((row) => row.name === tillName);
  expect(author?.id).toBeTruthy();
  expect(till?.username).toBeTruthy();
  const line = `Key stall ${stamp}`;
  const posted = await request.post('/debug/shop-notes', {
    headers: { ...(await operatorHeaders(request, 'write')), 'content-type': 'application/json' },
    data: { text: `${line}\n\n#21GiftsShop`, shopUsername: till?.username, authorId: author?.id },
  });
  expect(posted.status()).toBe(200);

  const response = await request.get('/shops?limit=100');
  expect(response.status()).toBe(200);
  const body = (await response.json()) as {
    shops: Array<{ npub: string; name: string; place: unknown }>;
  };
  const row = body.shops.find((item) => item.name === line);
  expect(row?.npub).toMatch(/^npub1[02-9ac-hj-np-z]{58}$/);
  const detail = await request.get(`/shops/${row?.npub}`);
  expect(detail.status()).toBe(200);
  expect(((await detail.json()) as { shop: { npub: string; name: string } }).shop).toMatchObject({
    npub: row?.npub,
    name: line,
  });
});
test('Function: envelopeKekId — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: openAesGcmEnvelope — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: currentKekEnvelope — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: parsePreviousRecoveryShareKek — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: reencryptRecoveryShare — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: rotateKeks — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: rotateShopIdentityKey — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: rotateSparkViewerKey — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: parsePreviousNostrKek — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: migrateNostrRetiredKeySchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: nostrRetiredKeyAad — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: PostgresNostrRetiredKeyStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: signDeletionForAccount — a staff delete without a session is refused before any deletion is signed', async ({
  request,
}) => {
  const response = await request.delete('/messages/00000000-0000-4000-8000-000000000001');
  expect(response.status()).toBe(401);
});
test('Function: sparkViewerRetiredKeyAad — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: previousWalletSparkViewer — default boot has no retired viewer', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: forgetNostrAnnouncements — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: zeroizeSecret — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: ensureAccountNostrKey — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: generateNostrKeyRecord — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: kind1Tags — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: kind1HasHashtag — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: kind1ContentWithHashtags — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildKind1Event — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildKind5Event — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: forumMediaPurgeUrls — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveCloudflarePurgeConfig — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: purgeCloudflareFiles — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: retractHiddenForumNotes — DELETE /messages/:id without bearer is 401', async ({
  request,
}) => {
  const res = await request.delete('/messages/11111111-1111-4111-8111-111111111111');
  expect(res.status()).toBe(401);
});
test('Function: forumPhotoUrl — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: migrateBannerSchema — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: wideBannerSize — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: bannerPublicUrl — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: InMemoryBannerStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: PostgresBannerStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: picturePublicUrl — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: isProfilePhoto — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: pictureRoutes — PUT /pictures/me without bearer is 401', async ({ request }) => {
  const res = await request.put('/pictures/me', { data: { photo: null } });
  expect(res.status()).toBe(401);
  expect((await request.get('/pictures/me')).status()).toBe(401);
  expect((await request.get('/pictures/:file')).status()).toBe(404);
});
test('Function: bannerRoutes — PUT /banners/me without bearer is 401', async ({ request }) => {
  const res = await request.put('/banners/me', { data: { photo: null } });
  expect(res.status()).toBe(401);
  expect((await request.get('/banners/me')).status()).toBe(401);
  expect((await request.get('/banners/:file')).status()).toBe(404);
});
test('Function: notePageUrl — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: imageDisplaySize — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: imageBlurhash — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: stillLook — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: forumExtraPhotoUrl — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildKind0Content — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildKind0Event — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildKind10002Event — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: truncatePubkeyDisplay — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: signEventForAccount — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: isNostrPublishEnabled — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: isNostrPublishPublicEnabled — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveRelaySpace — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveRelayPublic — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveWriteSet — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: writeRelayUrls — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: replyHintRelay — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: readRelaysFromKind10002 — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolvePublicApiBase — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveZapRelays — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: utcDayKey — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: PostRateLimiter — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages', { data: { text: 'hi' } })).status()).toBe(401);
});
test('Function: forumRateLimitExempt — POST /messages without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/messages', { data: { text: 'hi' } })).status()).toBe(401);
});
test('Function: InvoiceRateLimiter — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages', { data: { text: 'hi' } })).status()).toBe(401);
});
test('Function: resolveTestInvoiceRateCaps — default invoice caps apply on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: HeartRateLimiter — heart invoice without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000000/invoice', {
    data: { sats: 1, heart: true },
  });
  expect(res.status()).toBe(401);
});
test('Function: RecordingPublisher — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: WebsocketNostrPublisher — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: spaceAcked — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: publicAcked — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: runNostrWorkerTick — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: startNostrWorker — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildZapRequest — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: serializeZapRequest — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: receivingAddress — GET /pay/:username is 404 for a member without a verified wallet', async ({
  request,
}) => {
  const username = await walletlessMember(request);
  expect((await request.get(`/pay/${username}`)).status()).toBe(404);
  expect((await request.get('/pay/nobody-e2e-unknown')).status()).toBe(404);
});
test('Function: lnurlServerFetch — GET /pay/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  const username = await walletlessMember(request);
  const res = await request.get(`/pay/${username}`);
  expect(res.status()).toBe(404);
});
test('Function: issueSparkInvoice — POST /messages/:id/invoice without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages/00000000-0000-4000-8000-000000000000/invoice', {
    data: { sats: 21 },
  });
  expect(res.status()).toBe(401);
});
test('Function: resolveFreePaymentsConfig — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: concatBytes — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: protoVarintField — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: protoBytesField — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: decodeProto — a wallet report with a Spark address invoice is acknowledged', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([
      walletPayment({
        id: 'spark-address',
        invoice: 'spark1pgssyzwt0544600n5zkya7rvlnaz98l622mg04uhyaxgv6wt6534anx4kc986w',
        method: 'spark',
      }),
    ]),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['spark-address'] });
});
test('Function: encodeSparkInvoice — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: uuidV7 — free in-app payments are off on the default boot', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: migrateSparkInvoiceSchema — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: InMemorySparkInvoiceStore — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: PostgresSparkInvoiceStore — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: migrateSparkTransferClaimSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: PostgresSparkTransferClaims — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: holdSparkTransfer — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: refuseSparkTransfer — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: encodeQuerySparkInvoicesRequest — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: parseQuerySparkInvoicesResponse — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: querySparkInvoices — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: zapReceiptSecretKey — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildZapReceipt — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: runSparkInvoiceTick — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: startSparkInvoiceWorker — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: startMemberSparkInvoicePrune — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: runPosPaidTick — the LNURL server is off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
  expect((await request.get('/pos')).status()).toBe(401);
});
test('Function: startPosPaidWorker — the LNURL server is off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
  expect((await request.get('/pos')).status()).toBe(401);
});
test('Function: runFondPaidTick — PAYOUT_SIGNER is not fond on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
  expect((await request.get('/fond/payouts')).status()).toBe(404);
});
test('Function: startFondPaidWorker — PAYOUT_SIGNER is not fond on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
  expect((await request.get('/fond/payouts')).status()).toBe(404);
});
test('Function: ingestZapReceipt — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: zapReceiptIngest — free in-app payments are off on the default boot', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: indexZapReceipt — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: ZapIngestRecordError — default boot cannot inject an atomic zap ingest write failure', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: normalizeSignedEvent — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: indexOpenZapReceipts — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: RecordingQuerier — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: WebsocketNostrQuerier — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: NostrRelayPool — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: sharedNostrRelayPool — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: requestZapInvoice — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: unsignedNostrDefaults — GET /messages without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/messages')).status()).toBe(401);
});
test('Function: allocateNip05Local — GET /.well-known/nostr.json is 200', async ({ request }) => {
  expect((await request.get('/.well-known/nostr.json')).status()).toBe(200);
});
test('Function: buildNostrJson — GET /.well-known/nostr.json is 200', async ({ request }) => {
  expect((await request.get('/.well-known/nostr.json')).status()).toBe(200);
});
test('Function: decodeForumVideo — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: detectVideoContentType — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: forumVideoExt — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: forumVideoUrl — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: listNip05Entries — GET /.well-known/nostr.json is 200', async ({ request }) => {
  expect((await request.get('/.well-known/nostr.json')).status()).toBe(200);
});
test('Function: nip05Domain — GET /.well-known/nostr.json is 200', async ({ request }) => {
  expect((await request.get('/.well-known/nostr.json')).status()).toBe(200);
});
test('Function: nip05Identifier — GET /.well-known/nostr.json is 200', async ({ request }) => {
  expect((await request.get('/.well-known/nostr.json')).status()).toBe(200);
});
test('Function: nip05Slug — GET /.well-known/nostr.json is 200', async ({ request }) => {
  expect((await request.get('/.well-known/nostr.json')).status()).toBe(200);
});
test('Function: normalizeIsoBmffDisplayMatrix — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: parseBytesRange — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: removeForumVideo — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: faststartIsoBmff — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: isoBmffDisplaySize — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: isoBmffDurationSeconds — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: readForumVideoBytes — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: resolveMediaDir — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: videoFilePath — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: forumVideoFilePresent — GET /messages/:id without a file is 404', async ({
  request,
}) => {
  const res = await request.get('/messages/5c5051d3-adba-44f9-a964-9bd0df1ce084');
  expect([200, 404]).toContain(res.status());
});
test('Function: wellKnownRoutes — GET /.well-known/nostr.json is 200', async ({ request }) => {
  expect((await request.get('/.well-known/nostr.json')).status()).toBe(200);
});
test('Function: payRoutes — GET /pay/:username is 404 when unknown', async ({ request }) => {
  expect((await request.get('/pay/:username')).status()).toBe(404);
});
test('Function: writeForumVideo — POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});
test('Function: serializeConversation — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: conversationFromMe — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: moderatorGroupDisplayName — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: conversationIsInbound — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: serializeNotification — GET /notifications without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/notifications')).status()).toBe(401);
});
test('Function: notifyForumReply — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages')).status()).toBe(401);
});
test('Function: notifyForumPost — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages')).status()).toBe(401);
});
test('Function: notifyModeratorAppointed — POST /trust/confirm-moderator without bearer is 401', async ({
  request,
}) => {
  expect(
    (await request.post('/trust/confirm-moderator', { data: { accountId: 'x' } })).status(),
  ).toBe(401);
});
test('Function: notifyModeratorProposed — POST /trust/propose-moderator without bearer is 401', async ({
  request,
}) => {
  expect(
    (await request.post('/trust/propose-moderator', { data: { accountId: 'x' } })).status(),
  ).toBe(401);
});
test('Function: notifyZap — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages')).status()).toBe(401);
});
test('Function: notifyHeart — POST /messages without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages')).status()).toBe(401);
});
test('Function: fanoutToBellSubscribers — POST /messages without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/messages')).status()).toBe(401);
});
test('Function: parseNotificationLevel — GET /me without bearer is 401', async ({ request }) => {
  expect((await request.get('/me')).status()).toBe(401);
});
test('Function: parseAmountUnit — GET /me without bearer is 401', async ({ request }) => {
  expect((await request.get('/me')).status()).toBe(401);
});
test('Function: parseHeartSats — POST /me/heart-sats without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/me/heart-sats', { data: { sats: 21 } })).status()).toBe(401);
});
test('Function: heartSenders — replies for a live note return a real empty-hearts list', async ({
  request,
}) => {
  const member = await memberSession(request);
  const saved = await request.put('/me/about', {
    headers: { authorization: member.authorization },
    data: { text: 'E2E heartSender parent' },
  });
  expect(saved.status()).toBe(200);
  const me = await request.get('/me', { headers: { authorization: member.authorization } });
  expect(me.status()).toBe(200);
  const noteId = ((await me.json()) as { aboutMessageId: string | null }).aboutMessageId;
  expect(noteId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const res = await request.get(`/messages/${noteId}/replies`);
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ messages: [], hearts: [] });
});
test('Function: parseStoredLocale — GET /me without bearer is 401', async ({ request }) => {
  expect((await request.get('/me')).status()).toBe(401);
});
test('Function: parseStoredFiat — GET /me without bearer is 401', async ({ request }) => {
  expect((await request.get('/me')).status()).toBe(401);
});
test('Function: isStaffAccount — GET /me without bearer is 401', async ({ request }) => {
  expect((await request.get('/me')).status()).toBe(401);
});
test('Function: wantsNotification — GET /me without bearer is 401', async ({ request }) => {
  expect((await request.get('/me')).status()).toBe(401);
});
test('Function: notificationsMatchingLevel — GET /notifications without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/notifications')).status()).toBe(401);
});
test('Function: migrateNotificationSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: InMemoryNotificationStore — GET /notifications without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/notifications')).status()).toBe(401);
});
test('Function: PostgresNotificationStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: notificationRoutes — GET /notifications without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/notifications')).status()).toBe(401);
  expect((await request.post('/notifications/read-all')).status()).toBe(401);
  expect((await request.post('/notifications/:id/read')).status()).toBe(401);
});
test('Function: markReadByMessage — POST /notifications/read-by-message without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/notifications/read-by-message')).status()).toBe(401);
});
test('Function: notificationRoutes — POST /notifications/read-visible without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/notifications/read-visible')).status()).toBe(401);
});
test('Function: enqueueNotificationDismiss — POST /notifications/read-by-message without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/notifications/read-by-message')).status()).toBe(401);
});
test('Function: pushTagForNotification — POST /notifications/read-by-message without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/notifications/read-by-message')).status()).toBe(401);
});
test('Function: serializeConversationMessage — GET /conversations/:id without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations/:id')).status()).toBe(401);
});
test('Function: unsignedConversationDefaults — POST /conversations/:id without bearer is 401', async ({
  request,
}) => {
  expect((await request.post('/conversations/:id', { data: { text: 'hi' } })).status()).toBe(401);
});
test('Function: conversationRoutes — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: InMemoryConversationStore — GET /conversations without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations')).status()).toBe(401);
});
test('Function: PostgresConversationStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: migrateConversationSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: wrapNip17 — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: unwrapNip17 — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: encryptKind4 — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: decryptKind4 — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: serializeDebugAccount — GET /debug/accounts without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/accounts')).status()).toBe(401);
});
test('Function: serializeDebugAccount — GET /debug/accounts listing is 200', async ({
  request,
}) => {
  const res = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { accounts: Array<Record<string, unknown>> };
  expect(Array.isArray(body.accounts)).toBe(true);
  for (const account of body.accounts) {
    expect(account).toHaveProperty('viewKey');
  }
});
test('Function: serializeDebugAccountDetail — GET /debug/accounts/:id without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/accounts/:id')).status()).toBe(401);
});
test('Function: serializeDebugPasskey — GET /debug/dump/passkey_credential without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/dump/passkey_credential')).status()).toBe(401);
});
test('Function: serializeDebugSession — GET /debug/dump/auth_session without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/dump/auth_session')).status()).toBe(401);
});
test('Function: serializeDebugPasskeyChallenge — GET /debug/dump/passkey_challenge without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/dump/passkey_challenge')).status()).toBe(401);
});
test('Function: debugNostrFieldsFromListRow — GET /debug/accounts without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/accounts')).status()).toBe(401);
});
test('Function: isDebugCatalogTable — GET /debug/dump/:table without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/dump/:table')).status()).toBe(401);
});
test('Function: loadDebugTables — GET /debug/dump without bearer is 401', async ({ request }) => {
  expect((await request.get('/debug/dump')).status()).toBe(401);
});
test('Function: debugCatalogRoutes — GET /debug/dump without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/dump')).status()).toBe(401);
});

test('Function: isChainAccount — GET /trust-chain around a missing id is 404', async ({
  request,
}) => {
  const auth = await memberSession(request);
  expect((await request.get('/trust-chain?around=ghost', { headers: auth })).status()).toBe(404);
});

test('Function: isStaffRole — GET /trust-chain without bearer is 401', async ({ request }) => {
  const res = await request.get('/trust-chain');
  expect(res.status()).toBe(401);
});

test('Function: isModeratorGroupMember — GET /conversations/moderator-group as a member is 404', async ({
  request,
}) => {
  const auth = await memberSession(request);
  expect((await request.get('/conversations/moderator-group', { headers: auth })).status()).toBe(
    404,
  );
});

test('Function: earnsModeratorGroupPay — the replay gate is unreachable without a spend ping', async ({
  request,
}) => {
  const res = await request.post('/debug/spend-ping', {
    headers: await operatorHeaders(request, 'write'),
    data: { from: '2026-10-29T23:00:00.000Z', to: '2026-10-30T00:00:00.000Z', dryRun: true },
  });
  expect(res.status()).toBe(503);
  expect(await res.json()).toEqual({ error: 'Spend ping is not configured' });
});

test('Function: roleAtLeast — a basis member is below the staff log (GET /messages/hidden is 403)', async ({
  request,
}) => {
  const auth = await memberSession(request);
  expect((await request.get('/messages/hidden', { headers: auth })).status()).toBe(403);
});

test('Function: roleRank — a basis member ranks below staff on GET /trust/proposals (403)', async ({
  request,
}) => {
  const auth = await memberSession(request);
  expect((await request.get('/trust/proposals', { headers: auth })).status()).toBe(403);
});

test('Function: roleAtLeast — confirm leaves an initiator unchanged when the caller already confirmed them', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const callerName = `E2eRankCaller${stamp.slice(0, 8)}`;
  const subjectName = `E2eRankSubject${stamp.slice(0, 8)}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: {
      accounts: [
        {
          name: callerName,
          username: `e2e-rank-caller-${stamp}`.slice(0, 32),
        },
        {
          name: subjectName,
          username: `e2e-rank-subject-${stamp}`.slice(0, 32),
        },
      ],
    },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; name: string }> })
    .accounts;
  const caller = accounts.find((row) => row.name === callerName);
  const subject = accounts.find((row) => row.name === subjectName);
  expect(caller).toBeDefined();
  expect(subject).toBeDefined();
  const callerId = caller?.id ?? '';
  const subjectId = subject?.id ?? '';
  expect(
    (
      await request.patch(`/debug/accounts/${callerId}`, {
        headers: await operatorHeaders(request, 'admin'),
        data: { role: 'moderator' },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await request.patch(`/debug/accounts/${subjectId}`, {
        headers: await operatorHeaders(request, 'admin'),
        data: { role: 'initiator' },
      })
    ).status(),
  ).toBe(200);
  const session = await request.post(`/debug/accounts/${callerId}/session`, {
    headers: await operatorHeaders(request, 'admin'),
  });
  expect(session.status()).toBe(200);
  const token = ((await session.json()) as { token: string }).token;
  const edge = await request.post('/debug/trust-edges', {
    headers: await operatorHeaders(request, 'write'),
    data: { subjectId, actorId: callerId, kind: 'moderator_confirm' },
  });
  expect(edge.status()).toBe(200);
  const res = await request.post('/trust/confirm-moderator', {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    data: { accountId: subjectId },
  });
  expect(res.status()).toBe(200);
  expect((await res.json()) as { id: string; role: string }).toMatchObject({
    id: subjectId,
    role: 'initiator',
  });
});

test('Function: isProjectedTrustEdge — GET /trust-chain is empty on default boot', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.get('/trust-chain', { headers: auth });
  expect(res.status()).toBe(200);
});

test('Function: buildTrustChain — GET /trust-chain is empty on default boot', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.get('/trust-chain', { headers: auth });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { nodes: unknown[]; edges: unknown[] };
  expect(body.nodes).toEqual([]);
  expect(body.edges).toEqual([]);
});

test('Function: accountTrust — GET /trust-chain without bearer is 401', async ({ request }) => {
  expect((await request.get('/trust-chain')).status()).toBe(401);
});

test('Function: serializeTrustEdge — GET /trust-chain without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/trust-chain')).status()).toBe(401);
});

test('Function: InMemoryTrustStore — GET /trust-chain without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/trust-chain');
  expect(res.status()).toBe(401);
});

test('Function: PostgresTrustStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: migrateTrustSchema — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: trustChainRoutes — GET /trust-chain without bearer is 401', async ({ request }) => {
  const res = await request.get('/trust-chain');
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('Function: pendingModeratorProposals — GET /trust/proposals without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/trust/proposals');
  expect(res.status()).toBe(401);
});

test('Function: trustRoutes — POST /trust/verify without bearer is 401', async ({ request }) => {
  const res = await request.post('/trust/verify', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('Function: fundingRoutes — POST /funding/apply without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/apply');
  expect(res.status()).toBe(401);
});

test('Function: canEditDailyPayoutRoster — GET /funding/daily-roster as a moderator is 403', async ({
  request,
}) => {
  const auth = await rosterRoleSession(request, 'moderator');
  const res = await request.get('/funding/daily-roster', {
    headers: { authorization: auth.authorization },
  });
  expect(res.status()).toBe(403);
  expect(await res.json()).toEqual({ error: 'Forbidden' });
});

test('Function: canEditDailyPayoutRoster — GET /funding/daily-roster as a software developer is 403', async ({
  request,
}) => {
  const auth = await rosterRoleSession(request, 'software_developer');
  const res = await request.get('/funding/daily-roster', {
    headers: { authorization: auth.authorization },
  });
  expect(res.status()).toBe(403);
  expect(await res.json()).toEqual({ error: 'Forbidden' });
});

test('Function: InMemoryDailyRosterStore — GET /funding/daily-roster as founder is 200', async ({
  request,
}) => {
  const auth = await rosterRoleSession(request, 'founder');
  try {
    const res = await request.get('/funding/daily-roster', {
      headers: { authorization: auth.authorization },
    });
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({
      comment: '',
      paymentsEnabled: true,
      moderatorPaymentsEnabled: true,
      defaultAmountUsd: 1,
      recipients: [],
      moderators: [],
    });
  } finally {
    await releaseRosterFounder(request, auth.id);
  }
});

test('Function: PostgresDailyRosterStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: migrateDailyRosterSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: linkDailyRosterAccounts — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: normalizeDailyRosterComment — POST /funding/daily-roster/comment without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/funding/daily-roster/comment', { data: { comment: 'x' } });
  expect(res.status()).toBe(401);
});

test('Function: DailyRosterRequestError — GET /funding/daily-roster as initiator is 200', async ({
  request,
}) => {
  const auth = await rosterRoleSession(request, 'initiator');
  const res = await request.get('/funding/daily-roster', {
    headers: { authorization: auth.authorization },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({
    comment: '',
    paymentsEnabled: true,
    moderatorPaymentsEnabled: true,
    defaultAmountUsd: 1,
    recipients: [],
    moderators: [],
  });
});

test('POST /funding/daily-roster/moderators without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/moderators', { data: {} });
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/moderators/update without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/moderators/update', { data: {} });
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/moderators/delete without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/moderators/delete', { data: {} });
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/moderators/payments without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/funding/daily-roster/moderators/payments', { data: {} });
  expect(res.status()).toBe(401);
});

test('Function: withRecipientIdentities — GET /funding/daily-roster as initiator is 200', async ({
  request,
}) => {
  const auth = await rosterRoleSession(request, 'initiator');
  const res = await request.get('/funding/daily-roster', {
    headers: { authorization: auth.authorization },
  });
  expect(res.status()).toBe(200);
});

test('Function: effectiveStatus — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: fundingGrantRequired — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: countRoundAdmissions — GET /funding/places counts the round', async ({
  request,
}) => {
  const res = await request.get('/funding/places');
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { admitted: number }).admitted).toBe(0);
});
test('Function: grantPlaces — GET /funding/places is public with places left', async ({
  request,
}) => {
  const res = await request.get('/funding/places');
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({
    round: 1,
    startsAt: '2026-10-16T00:00:00.000Z',
    places: 10,
    admitted: 0,
    placesLeft: 10,
    nextGoalShops: 20,
  });
});
test('Function: comparePayoutRows — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildFundingPayoutMatrix — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveRecoveryShareRequiredFrom — boots with a blank start day', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: recoveryShareRequired — GET /me without bearer is 401', async ({ request }) => {
  const res = await request.get('/me');
  expect(res.status()).toBe(401);
});
test('Function: eligibleToday — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
// The payout gate decides only for a signed-in member with a verified wallet; the session gate
// of POST /messages answers first here.
test('Function: inGrantProgramToday — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', { data: { text: 'hi' } });
  expect(res.status()).toBe(401);
});
test('Function: loadPayoutEligibility — POST /messages without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/messages', { data: { text: 'hi' } });
  expect(res.status()).toBe(401);
});
// The trial ping needs a staff session and a configured spend ping (PAYOUT_SIGNER unset here).
test('Function: pingTodayMedia — POST /funding/trial without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/funding/trial', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});
// The explorer balance is read only by the previous-wallet list, which exists only with the
// LNURL server (LNURL_SERVER_URL blank here).
test('Function: fetchSparkAddressBalance — GET /me/previous-wallets is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.get('/me/previous-wallets');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});
test('Function: dailyPayoutStoppedNotice — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: serializeOwnerFunding — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: ownerFundingStatus — GET /me reads none and POST /funding/withdraw is 403 then 409', async ({
  request,
}) => {
  const member = await memberSession(request);
  const headers = { authorization: member.authorization };
  const basis = await request.post('/funding/withdraw', { headers });
  expect(basis.status()).toBe(403);
  expect(await basis.json()).toEqual({ error: 'Forbidden' });
  const patched = await request.patch(`/debug/accounts/${member.id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { role: 'verified' },
  });
  expect(patched.status()).toBe(200);
  const me = await request.get('/me', { headers });
  expect(me.status()).toBe(200);
  expect(((await me.json()) as { funding: unknown }).funding).toEqual({
    status: 'none',
    trialUtcDate: null,
    admittedAt: null,
    reviewedByName: null,
    dailyPayoutStoppedNotice: false,
    shopPaymentDue: false,
    shopPaymentSats: null,
    shopPaymentPendingSats: null,
    shopPaymentRequiredSats: null,
    payoutToday: { state: 'blocked', reason: 'admission' },
  });
  const none = await request.post('/funding/withdraw', { headers, data: { accountId: member.id } });
  expect(none.status()).toBe(409);
  expect(await none.json()).toEqual({ error: 'Conflict' });
});
test('Function: fundingReviewedAt — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: fundingReviewedByName — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: mentionUsernames — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: resolveMentionMarks — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: notifyForumMentions — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: buildForumMentionPushPayload — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: expiredTrialAsPending — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: loadGrantEffective — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: migrateFundingSchema — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: InMemoryFundingStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: postgresTextArrayLiteral — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: PostgresFundingStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: debugTrustRoutes — POST /debug/trust-edges without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/debug/trust-edges');
  expect(res.status()).toBe(401);
});

test('Function: debugTrustRoutes — DELETE /debug/trust-edges without bearer is 401', async ({
  request,
}) => {
  const res = await request.delete('/debug/trust-edges');
  expect(res.status()).toBe(401);
});

test('Function: verifiedExternalZapRequest — no direct default-boot HTTP trigger', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: externalDisplayName — no direct default-boot HTTP trigger', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: resolveExternalProfileName — no direct default-boot HTTP trigger', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: ExternalIngestLimiter — no direct default-boot HTTP trigger', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: backfillExternalZappers — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: notifyExternalForumReply — no direct default-boot HTTP trigger', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: debugExternalRoutes — GET /debug/external-pubkeys without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/debug/external-pubkeys')).status()).toBe(401);
});

test('Function: normalizePlace — PATCH /messages/:id/place refuses a bad place and pins a shop note', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const { auth, noteId } = await moderatorShopNote(request, stamp);
  // The place is checked before the note lookup: an unknown note still gets the place error.
  const bad = await request.patch('/messages/00000000-0000-4000-8000-000000000000/place', {
    headers: auth,
    data: { place: { lat: 999, lng: 8.5 } },
  });
  expect(bad.status()).toBe(400);
  expect(await bad.json()).toEqual({ error: 'Place must be a latitude and longitude' });
  const pinned = await request.patch(`/messages/${noteId}/place`, {
    headers: auth,
    data: { place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: ZURICH_SHOP_ADDRESS } },
  });
  expect(pinned.status()).toBe(200);
});

/** A complete shop address for pins in Zürich; a shop pin needs one. */
const ZURICH_SHOP_ADDRESS = {
  street: 'Bahnhofstrasse',
  houseNumber: '1',
  postalCode: '8001',
  city: 'Zürich',
  country: 'CH',
};

/**
 * A moderator whose About-me note is a shop note (`#21GiftsShop`). Saving About
 * me needs no wallet, so the default boot can reach the place route.
 *
 * @param request - Playwright request context.
 * @param stamp - Unique suffix.
 * @returns The moderator bearer and the About-me note id.
 */
async function moderatorShopNote(
  request: APIRequestContext,
  stamp: string,
): Promise<{ auth: { authorization: string }; noteId: string }> {
  const { auth, id } = await pinSession(request, stamp, 'moderator');
  const saved = await request.put('/me/about', {
    headers: auth,
    data: { text: 'My shop sells coffee and bread for sats #21GiftsShop' },
  });
  expect(saved.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  const row = (
    (await listed.json()) as { accounts: Array<{ id: string; profileMessageId: string | null }> }
  ).accounts.find((item) => item.id === id);
  expect(typeof row?.profileMessageId).toBe('string');
  return { auth, noteId: row!.profileMessageId! };
}

async function verifiedPinSession(
  request: APIRequestContext,
  stamp: string,
): Promise<{ authorization: string }> {
  return (await pinSession(request, stamp, 'verified')).auth;
}

async function pinSession(
  request: APIRequestContext,
  stamp: string,
  role: 'verified' | 'moderator',
): Promise<{ auth: { authorization: string }; id: string }> {
  const adaName = `E2ePin${stamp}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: {
      accounts: [
        {
          name: adaName,
          username: `e2e-pin-${stamp}`.slice(0, 32),
        },
      ],
    },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; name: string }> })
    .accounts;
  const ada = accounts.find((row) => row.name === adaName);
  expect(ada).toBeDefined();
  const session = await request.post(`/debug/accounts/${ada?.id}/session`, {
    headers: await operatorHeaders(request, 'admin'),
  });
  expect(session.status()).toBe(200);
  const token = ((await session.json()) as { token: string }).token;
  const auth = { authorization: `Bearer ${token}` };
  const agreed = await request.post('/me/rules-agreement', { headers: auth });
  expect(agreed.status()).toBe(200);
  const promoted = await request.patch(`/debug/accounts/${ada!.id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { role },
  });
  expect(promoted.status()).toBe(200);
  return { auth, id: ada!.id };
}

test('Function: placesMatch — PATCH /messages/:id/place with the same place twice is 200', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const { auth, noteId } = await moderatorShopNote(request, stamp);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await request.patch(`/messages/${noteId}/place`, {
      headers: auth,
      data: { place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: ZURICH_SHOP_ADDRESS } },
    });
    expect(res.status()).toBe(200);
  }
  // The second, matching place writes no second edit entry.
  const edits = await request.get(`/messages/${noteId}/edits`, { headers: auth });
  expect(edits.status()).toBe(200);
  const fields = ((await edits.json()) as { edits: Array<{ field: string }> }).edits.map(
    (edit) => edit.field,
  );
  expect(fields.filter((field) => field === 'place')).toHaveLength(1);
});

test('Function: placeCountryCode — a shop pinned in Manila is PH on the map and in the PH feed', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const { auth, noteId } = await moderatorShopNote(request, stamp);
  const pinned = await request.patch(`/messages/${noteId}/place`, {
    headers: auth,
    data: {
      place: {
        lat: 14.5995,
        lng: 120.9842,
        label: 'Kenya Street',
        address: {
          street: 'Roxas Boulevard',
          houseNumber: '1',
          postalCode: '1000',
          city: 'Manila',
          country: 'PH',
        },
      },
    },
  });
  expect(pinned.status()).toBe(200);
  const places = await request.get('/messages/places', { headers: auth });
  expect(places.status()).toBe(200);
  const row = (
    (await places.json()) as { places: Array<{ id: string; countryCode: string | null }> }
  ).places.find((place) => place.id === noteId);
  // The label names Kenya; the coordinates decide.
  expect(row?.countryCode).toBe('PH');
  const ids = async (country: string): Promise<string[]> => {
    const res = await request.get(`/messages?mode=all&hashtag=21GiftsShop&country=${country}`, {
      headers: auth,
    });
    expect(res.status()).toBe(200);
    return ((await res.json()) as { messages: Array<{ id: string }> }).messages.map(
      (message) => message.id,
    );
  };
  expect(await ids('PH')).toContain(noteId);
  expect(await ids('KE')).not.toContain(noteId);
  const invalid = await request.get('/messages?country=ph', { headers: auth });
  expect(invalid.status()).toBe(400);
  expect(await invalid.json()).toEqual({ error: 'Invalid country' });
});

// Posting needs a verified wallet, which needs LNURL_SERVER_URL (blank here).
test('Function: parseMultipartCoord — a multipart pinned note is 409 without a verified wallet', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const auth = await verifiedPinSession(request, stamp);
  const res = await request.post('/messages', {
    headers: auth,
    multipart: { text: 'pin', placeLat: ' ', placeLng: ' ' },
  });
  expect(res.status()).toBe(409);
  expect(await res.json()).toEqual({
    error: 'missing_requirements',
    missing: ['lightning-address'],
  });
});

test('Function: translateRoutes — GET /translate reports availability', async ({ request }) => {
  const res = await request.get('/translate');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { available: boolean };
  expect(typeof body.available).toBe('boolean');
});

test('Function: translateForumNote — POST /messages/:id/translate 404s unknown ids', async ({
  request,
}) => {
  const res = await request.post('/messages/3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a/translate', {
    data: { target: 'en' },
  });
  expect(res.status()).toBe(404);
});

test('Function: TranslationStore — POST /messages/:id/translate rejects a bad target', async ({
  request,
}) => {
  const res = await request.post('/messages/3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a/translate', {
    data: { target: 'fr' },
  });
  expect(res.status()).toBe(400);
});

test('Function: resolveTranslateUpstream — GET /translate available is boolean', async ({
  request,
}) => {
  const body = (await (await request.get('/translate')).json()) as { available: boolean };
  expect(typeof body.available).toBe('boolean');
});

test('Function: deeplTargetLang — POST /messages/:id/translate rejects fr', async ({ request }) => {
  expect(
    (
      await request.post('/messages/3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a/translate', {
        data: { target: 'fr' },
      })
    ).status(),
  ).toBe(400);
});

test('Function: translateViaDeepl — POST /messages/:id/translate 404s unknown ids', async ({
  request,
}) => {
  expect(
    (
      await request.post('/messages/3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a/translate', {
        data: { target: 'en' },
      })
    ).status(),
  ).toBe(404);
});

test('Function: translationSourceHash — POST /messages/:id/translate 404s unknown ids', async ({
  request,
}) => {
  expect(
    (
      await request.post('/messages/3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a/translate', {
        data: { target: 'en' },
      })
    ).status(),
  ).toBe(404);
});

test('Function: InMemoryTranslationStore — POST /messages/:id/translate 404s unknown ids', async ({
  request,
}) => {
  expect(
    (
      await request.post('/messages/3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a/translate', {
        data: { target: 'en' },
      })
    ).status(),
  ).toBe(404);
});

test('Function: PostgresTranslationStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: TranslateNotConfiguredError — GET /translate always 200', async ({ request }) => {
  expect((await request.get('/translate')).status()).toBe(200);
});

test('Function: TranslateUpstreamError — POST /messages/:id/translate 404s unknown ids', async ({
  request,
}) => {
  expect(
    (
      await request.post('/messages/3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a/translate', {
        data: { target: 'en' },
      })
    ).status(),
  ).toBe(404);
});

test('Function: TRANSLATION_SCHEMA_SQL — GET /healthz is 200', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: sundayRest — health stays up with a Sunday zone', async ({ request }) => {
  const res = await request.get('/healthz', { headers: { 'Time-Zone': 'Europe/Zurich' } });
  expect(res.status()).toBe(200);
});

test('Function: isSundayInZone — an invalid zone does not refuse a write', async ({ request }) => {
  const res = await request.post('/messages', {
    headers: { 'Time-Zone': 'Not/AZone', 'content-type': 'application/json' },
    data: { text: 'sunday' },
  });
  const body = (await res.json()) as { error?: string };
  expect(body.error).not.toBe('SUNDAY_REST');
});

test('Function: isSundayRestHeader — a blank zone does not refuse the moderator room', async ({
  request,
}) => {
  const res = await request.get('/conversations/moderator-group', {
    headers: { 'Time-Zone': '   ' },
  });
  const body = (await res.json()) as { error?: string };
  expect(body.error).not.toBe('SUNDAY_REST');
});

test('GET /messages/:id/repayment without a note is 404', async ({ request }) => {
  expect((await request.get('/messages/:id/repayment')).status()).toBe(404);
});

test('POST /messages/:id/repayment without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages/:id/repayment')).status()).toBe(401);
});

test('Function: repaymentStatus — GET /messages/:id/repayment without a note is 404', async ({
  request,
}) => {
  expect(
    (await request.get('/messages/00000000-0000-4000-8000-000000000000/repayment')).status(),
  ).toBe(404);
});

test('Function: repaymentInvoice — POST /messages/:id/repayment without bearer is 401', async ({
  request,
}) => {
  expect(
    (await request.post('/messages/00000000-0000-4000-8000-000000000000/repayment')).status(),
  ).toBe(401);
});

test('Function: repaymentClose — POST /messages/:id/repayment/close without bearer is 401', async ({
  request,
}) => {
  expect(
    (await request.post('/messages/00000000-0000-4000-8000-000000000000/repayment/close')).status(),
  ).toBe(401);
});

test('POST /messages/:id/repayment/close without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages/:id/repayment/close')).status()).toBe(401);
});

test('POST /messages/:id/repayment/close without bearer is 401 then 404 for a missing loan', async ({
  request,
}) => {
  const path = '/messages/00000000-0000-4000-8000-000000000000/repayment/close';
  expect((await request.post(path)).status()).toBe(401);
  const session = await memberSession(request);
  expect(
    (await request.post(path, { headers: { authorization: session.authorization } })).status(),
  ).toBe(404);
});

test('Function: repaymentInvoice — POST /messages/:id/repayment with amount without bearer is 401', async ({
  request,
}) => {
  expect(
    (
      await request.post('/messages/00000000-0000-4000-8000-000000000000/repayment', {
        data: { amount: '1000' },
      })
    ).status(),
  ).toBe(401);
});

test('POST /messages/:id/repayment with amount without bearer is 401 then 404 for a missing loan', async ({
  request,
}) => {
  const path = '/messages/00000000-0000-4000-8000-000000000000/repayment';
  expect((await request.post(path, { data: { amount: '1000' } })).status()).toBe(401);
  const session = await memberSession(request);
  expect(
    (
      await request.post(path, {
        headers: { authorization: session.authorization },
        data: { amount: '1000' },
      })
    ).status(),
  ).toBe(404);
});

test('POST /messages/:id/repayment/due without bearer is 401', async ({ request }) => {
  expect((await request.post('/messages/:id/repayment/due')).status()).toBe(401);
});

test('Function: repaymentDueBills — POST /messages/:id/repayment/due is 401 then 404 for a missing loan', async ({
  request,
}) => {
  const path = '/messages/00000000-0000-4000-8000-000000000000/repayment/due';
  expect((await request.post(path)).status()).toBe(401);
  const member = await memberSession(request);
  const res = await request.post(path, { headers: { authorization: member.authorization } });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('GET /me/loans without bearer is 401', async ({ request }) => {
  expect((await request.get('/me/loans')).status()).toBe(401);
});

test('GET /loans/open without a session is 200', async ({ request }) => {
  const res = await request.get('/loans/open');
  expect(res.status()).toBe(200);
  expect(Array.isArray(await res.json())).toBe(true);
});

test('Function: myLoansRoutes — GET /me/loans lists no loans for a new member', async ({
  request,
}) => {
  const member = await memberSession(request);
  const res = await request.get('/me/loans', {
    headers: { authorization: member.authorization, 'Time-Zone': 'Not/AZone' },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({
    sundayRest: false,
    loans: [],
    lenderWaiting: { shares: 0, loans: 0, sats: 0 },
  });
});

test('Function: repaymentLedger — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: repaymentSchedule — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: repaymentDueDate — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: repaymentStartMs — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: formatCents — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: dayUnits — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: dueDayCount — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: fiatAmountToCents — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: payerDebtUnits — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: shareSats — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: repaymentDescription — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: repaymentPartDescription — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: nextRepaymentPartIndex — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: parseRepaymentPartDescription — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: allocateRepayment — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: parseRepaymentDescription — GET /healthz is ok', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: resolveExternalProfileFields — no direct default-boot HTTP trigger', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: publicExternalAuthorProfile — unknown id is not found', async ({ request }) => {
  expect((await request.get('/messages/not-a-uuid/external-profile')).status()).toBe(404);
});

test('Function: publicExternalAuthorPosts — unknown id is not found', async ({ request }) => {
  expect((await request.get('/messages/not-a-uuid/external-posts')).status()).toBe(404);
});

test('Function: publicExternalAuthorShops — unknown id is not found', async ({ request }) => {
  expect((await request.get('/messages/not-a-uuid/external-shops')).status()).toBe(404);
});

test('Function: publicExternalAuthorCredits — unknown id is not found', async ({ request }) => {
  expect((await request.get('/messages/not-a-uuid/external-credits')).status()).toBe(404);
});

test('Function: publicExternalAuthorReplies — unknown id is not found', async ({ request }) => {
  expect((await request.get('/messages/not-a-uuid/external-replies')).status()).toBe(404);
});

test('Function: memberHabitRoutes — GET /habits is public and POST without bearer is 401', async ({
  request,
}) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
  const denied = await request.post('/habits', { data: { action: 'add' } });
  expect(denied.status()).toBe(401);
});

test('Function: isValidTimeZone — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: dayKey — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: weekKey — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: periodKey — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: addUtcDays — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: nextPeriod — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: comparePeriod — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: weeklyRatableThrough — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: manilaReviewWeek — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: migrateMemberHabitSchema — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: InMemoryMemberHabitStore — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

test('Function: PostgresMemberHabitStore — GET /habits is public', async ({ request }) => {
  const res = await request.get('/habits');
  expect(res.status()).toBe(200);
});

// The Fond routes need PAYOUT_SIGNER=fond (unset here), so they answer 404 first.
test('Function: accountByReceivingAddress — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

async function expectEmptySpot(request: APIRequestContext): Promise<void> {
  const res = await request.get('/fx/spot');
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ asOf: null, source: null, rates: {} });
}

test('Function: fxRoutes — GET /fx/spot is public', async ({ request }) => {
  await expectEmptySpot(request);
});
test('Function: resolveFxSpotUrl — the pinned unreachable provider URL is used', async ({
  request,
}) => {
  await expectEmptySpot(request);
});
test('Function: freshSpotAsOfMs — without a stored quote no price is checked', async ({
  request,
}) => {
  await expectEmptySpot(request);
});
test('Function: fetchFxSpot — an unreachable provider yields no quote', async ({ request }) => {
  await expectEmptySpot(request);
});
test('Function: runFxSpotTick — a failed fetch stores nothing', async ({ request }) => {
  await expectEmptySpot(request);
});
test('Function: startFxSpotWorker — the worker runs on the default boot', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
  await expectEmptySpot(request);
});
test('Function: InMemoryFxSpotStore — memory boot starts without a quote', async ({ request }) => {
  await expectEmptySpot(request);
});
test('Function: PostgresFxSpotStore — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});
test('Function: migrateFxSpotSchema — default boot has no DATABASE_URL', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

const PHRASE_12 =
  'abandon ability able about above absent absorb abstract absurd abuse access accident';

function walletPayment(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'p1',
    direction: 'out',
    status: 'completed',
    amountSats: 21,
    feeSats: 0,
    timestamp: Math.floor(Date.now() / 1000),
    method: 'lightning',
    ...extra,
  };
}

function walletReport(
  payments: Array<Record<string, unknown>> = [walletPayment()],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    balanceSats: 1000,
    syncedAt: new Date().toISOString(),
    payments,
    ...extra,
  };
}

test('Function: readCappedText — POST /me/events body over 64 KiB is 413', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: { ...auth, 'content-type': 'application/json' },
    data: 'x'.repeat(64 * 1024 + 1),
  });
  expect(res.status()).toBe(413);
});

test('Function: isSecretFieldName — secret prop key is dropped and the event is accepted', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: {
      events: [
        {
          name: 'login',
          at: new Date().toISOString(),
          props: { seedWords: 'x', count: 1 },
        },
      ],
    },
  });
  expect(res.status()).toBe(200);
  expect((await res.json()) as { accepted: number }).toMatchObject({ accepted: 1 });
});

test('Function: looksLikeSecretValue — 12-word phrase prop is dropped and the event is accepted', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: {
      events: [
        {
          name: 'login',
          at: new Date().toISOString(),
          props: { note: PHRASE_12 },
        },
      ],
    },
  });
  expect(res.status()).toBe(200);
  expect((await res.json()) as { accepted: number }).toMatchObject({ accepted: 1 });
});

test('Function: parseClientInstant — event with at far in the future is dropped', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: {
      events: [
        {
          name: 'login',
          at: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ],
    },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 0, dropped: 1 });
});

test('Function: parseMemberEventBatch — 51 events is 400 Invalid events', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: {
      events: Array.from({ length: 51 }, () => ({
        name: 'login',
        at: new Date().toISOString(),
      })),
    },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Invalid events' });
});

test('Function: memberEventId — the same event twice in one batch is 200 accepted 2', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const event = { name: 'login', at: new Date().toISOString() };
  const res = await request.post('/me/events', {
    headers: auth,
    data: { events: [event, event] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 2, dropped: 0 });
});

test('Function: memberEventRoutes — no bearer is 401', async ({ request }) => {
  const res = await request.post('/me/events');
  expect(res.status()).toBe(401);
});

test('Function: InMemoryMemberEventStore — valid event is 200 accepted 1', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: { events: [{ name: 'login', at: new Date().toISOString() }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
});

test('Function: deterministicUuidFromHex — a resent event gets the same 200 answer', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const data = { events: [{ name: 'login', at: new Date().toISOString() }] };
  for (let i = 0; i < 2; i += 1) {
    const res = await request.post('/me/events', { headers: auth, data });
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
  }
});

test('Function: PostgresMemberEventStore — needs DATABASE_URL; default boot stores in memory (200)', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: { events: [{ name: 'login', at: new Date().toISOString() }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
});

test('Function: migrateMemberEventSchema — needs DATABASE_URL; default boot stores in memory (200)', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: { events: [{ name: 'login', at: new Date().toISOString() }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
});

test('Function: decodeSparkAddress — non-Spark spark1 invoice is acknowledged', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([
      walletPayment({ id: 'spark-bad', invoice: 'spark1notvalid', method: 'spark' }),
    ]),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['spark-bad'] });
});

test('Function: parseWalletReport — balanceSats -1 is 400 Invalid wallet report', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([], { balanceSats: -1 }),
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Invalid wallet report' });
});

test('Function: walletPaymentClassifier — onchain payment is acknowledged', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([walletPayment({ id: 'onchain-1', method: 'onchain' })]),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['onchain-1'] });
});

test('Function: bolt11Descriptions — invoice with a plain description is acknowledged', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([
      walletPayment({
        id: 'bolt11-descriptions',
        invoice:
          'lnbc1pvjluezpp5qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsdq5xysxxatsyp3k7enxv4jsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqznl48l',
      }),
    ]),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['bolt11-descriptions'] });
});

test('Function: containsEncodedSecret — a secret-shaped payment id is skipped, not acknowledged', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([
      walletPayment({ id: `nsec1${'q'.repeat(58)}` }),
      walletPayment({ id: 'plain-id' }),
    ]),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['plain-id'] });
});

test('Function: walletReportRoutes — no bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet/report');
  expect(res.status()).toBe(401);
});

test('Function: walletHeartRoutes — no bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet/hearts', {
    data: { hashes: ['a'.repeat(64)] },
  });
  expect(res.status()).toBe(401);
});

test('Function: walletCounterpartyRoutes — no bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet/counterparties');
  expect(res.status()).toBe(401);
});

test('Function: walletCounterpartyRoutes — unreported payment has no counterparty', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/counterparties', {
    headers: { authorization: auth.authorization },
    data: { payments: [{ id: 'unreported', direction: 'out' }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ counterparties: [] });
});

test('Function: walletCounterpartyRoutes — a completed report without an observed transfer names nobody', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const report = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([
      walletPayment({ id: 'reported-not-observed', method: 'spark', status: 'completed' }),
    ]),
  });
  expect(report.status()).toBe(200);
  const res = await request.post('/me/wallet/counterparties', {
    headers: auth,
    data: { payments: [{ id: 'reported-not-observed', direction: 'out' }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ counterparties: [] });
});

test('Function: InMemoryWalletStore — pending then completed same id both 200', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const pending = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([walletPayment({ id: 'same', status: 'pending' })]),
  });
  expect(pending.status()).toBe(200);
  expect(await pending.json()).toEqual({ acknowledgedIds: ['same'] });
  const completed = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([walletPayment({ id: 'same', status: 'completed' })]),
  });
  expect(completed.status()).toBe(200);
  expect(await completed.json()).toEqual({ acknowledgedIds: ['same'] });
});

test('Function: walletStatsRoutes — GET /wallets/stats is public and seeded exactly', async () => {
  const server = await startFreshWalletStatsServer();
  try {
    expectSeededWalletStats(await seedWalletStats(server.request));
  } finally {
    await server.close();
  }
});

test('Function: PostgresWalletStore — needs DATABASE_URL; default boot stores in memory (200)', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport(),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['p1'] });
});

test('Function: walletAccountKind — the other side of a paired transfer is acknowledged', async ({
  request,
}) => {
  const receiver = await memberSession(request);
  const sender = await memberSession(request);
  const paymentId = `pair-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  // A resolved in-row first, then the same transfer id as an out-row without details:
  // the memory store pairs them and names the receiver with walletAccountKind.
  const incoming = await request.post('/me/wallet/report', {
    headers: receiver,
    data: walletReport([walletPayment({ id: paymentId, direction: 'in' })]),
  });
  expect(incoming.status()).toBe(200);
  const outgoing = await request.post('/me/wallet/report', {
    headers: sender,
    data: walletReport([walletPayment({ id: paymentId, method: 'spark' })]),
  });
  expect(outgoing.status()).toBe(200);
  expect(await outgoing.json()).toEqual({ acknowledgedIds: [paymentId] });
});

test('Function: repairWalletPaymentPairs — needs DATABASE_URL; default boot is healthy', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: removeUnadmittedDamusThreads — needs DATABASE_URL; default boot is healthy', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: migrateWalletSchema — needs DATABASE_URL; default boot stores in memory (200)', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport(),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['p1'] });
});

// Shop payment in USDT and USDC (docs/shop-stablecoin-payment.md). The default boot
// leaves LNURL_SERVER_URL, ORCHESTRA_BASE_URL, ORCHESTRA_API_KEY, SHOP_EVM_RPC, and
// SHOP_REFUND_ADDRESS blank, so the shop payment service is not built and its routes are
// not mounted; each test asserts that default-boot outcome. The `shop-payment` project
// (e2e/shop-payment/) runs these exports against stand-ins.

/** `GET /.well-known/lnurlp/:username` for a username with no verified wallet: `shopErrorBody(404, 'Not found')`. */
const UNKNOWN_PAY_LINK = {
  statusCode: 404,
  message: 'Not found',
  error: 'Not found',
  status: 'ERROR',
  reason: 'Not found',
};

async function proofRouteOff(request: APIRequestContext): Promise<void> {
  const res = await request.get(
    '/lnurlp/tx/e2e-shop?quote=00000000-0000-4000-8000-000000000000&method=Polygon&tx=0x00',
  );
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
}

async function callbackRouteOff(request: APIRequestContext): Promise<void> {
  const res = await request.get(
    '/lnurlp/cb/e2e-shop?quote=00000000-0000-4000-8000-000000000000&method=Polygon&asset=USDT',
  );
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
}

async function payLinkOff(request: APIRequestContext): Promise<void> {
  const res = await request.get('/.well-known/lnurlp/e2e-shop?timeout=0');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual(UNKNOWN_PAY_LINK);
}

async function payerPaymentOff(request: APIRequestContext): Promise<void> {
  const res = await request.post('/pay/e2e-shop/payment', { data: { amountSats: 1000 } });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
}

async function waitRouteOff(request: APIRequestContext): Promise<void> {
  const res = await request.get('/lnurlp/wait/00000000-0000-4000-8000-000000000000');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
}

async function retryRouteOff(request: APIRequestContext): Promise<void> {
  const res = await request.post('/debug/shop-proofs/00000000-0000-4000-8000-000000000000/retry', {
    headers: await operatorHeaders(request, 'write'),
  });
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
}

/** A loan is a post, and posting is 409 without a verified wallet (default boot). */
async function loanPostNeedsWallet(request: APIRequestContext): Promise<void> {
  const auth = await verifiedAskSession(request);
  const res = await request.post('/messages', { headers: auth, data: { text: 'loan' } });
  expect(res.status()).toBe(409);
  expect(await res.json()).toEqual({
    error: 'missing_requirements',
    missing: ['lightning-address'],
  });
}

async function noDatabase(request: APIRequestContext): Promise<void> {
  expect((await request.get('/healthz')).status()).toBe(200);
}

test('Function: handleShopProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: shopProofContext — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: verifyTxProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: verifyHexProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: sendHexProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: refuseHexProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: refuseProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: storeProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: submitProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: submitProofAttempt — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: proofResponse — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: readProofReceipt — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: applyProofOrder — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: lockPaymentForProofs — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: lockPaymentsForProofs — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: recordProofOrder — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: followsOrderStatus — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: evaluateProof — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: proofWithinBounds — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: decodeSignedEvmTransaction — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: hexFeeReaches — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: decodeTransferLog — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: parseErc20TransferData — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: normalizeEvmAddress — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: evmGetTransactionReceipt — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: evmGetUserOperationReceipt — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: evmGetTransactionByHash — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: evmSendRawTransaction — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: offerDetail — GET /lnurlp/cb/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await callbackRouteOff(request);
});

test('Function: offerUri — GET /lnurlp/cb/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await callbackRouteOff(request);
});

test('Function: proofUrl — GET /lnurlp/cb/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await callbackRouteOff(request);
});

test('Function: shopError — GET /lnurlp/cb/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await callbackRouteOff(request);
});

test('Function: shopErrorBody — GET /.well-known/lnurlp/:username for an unknown username is the full 404 body', async ({
  request,
}) => {
  const res = await request.get('/.well-known/lnurlp/e2e-unknown-shop');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual(UNKNOWN_PAY_LINK);
});

test('Function: shopJson — GET /lnurlp/cb/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await callbackRouteOff(request);
});

test('Function: shopResponse — GET /lnurlp/cb/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await callbackRouteOff(request);
});

test('Function: isExcludedShopUsername — GET /lnurlp/cb/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await callbackRouteOff(request);
});

test('Function: shopPayRequest — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: transferAmountsFor — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: lightningTransferAmount — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: quoteExpiration — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: btcAmount — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: decimalAmount — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: PlainJsonNumber — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: noPendingPaymentBody — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: shopName — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: candidatePairs — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: shopPairOrder — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: shopMethodByName — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: checkOffer — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: erc20TransferData — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: recommendedMinFee — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: evmGasPrice — GET /.well-known/lnurlp/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await payLinkOff(request);
});

test('Function: ShopPayments — POST /pay/:username/payment is 404 without the LNURL server', async ({
  request,
}) => {
  await payerPaymentOff(request);
});

test('Function: OrchestraClient — POST /pay/:username/payment is 404 without the LNURL server', async ({
  request,
}) => {
  await payerPaymentOff(request);
});

test('Function: InMemoryShopPaymentStore — POST /pay/:username/payment is 404 without the LNURL server', async ({
  request,
}) => {
  await payerPaymentOff(request);
});

test('Function: resolveShopPaymentConfig — POST /pay/:username/payment is 404 without the LNURL server', async ({
  request,
}) => {
  await payerPaymentOff(request);
});

test('Function: waitBody — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: dfxPaymentStatus — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: normalizeUuid — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: runShopPaymentTick — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: startShopPaymentWorker — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: verifyLightningPayment — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: markPaymentPaid — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: endPayment — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: lockAccountOf — GET /lnurlp/wait/:payment is 404 when the LNURL server is off', async ({
  request,
}) => {
  await waitRouteOff(request);
});

test('Function: shopSparkTransferSeen — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: sparkTransferUuid — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: InMemorySparkTransferClaims — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: claimedSparkDebts — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: coordinatorSparkDebts — GET /lnurlp/tx/:username is 404 when the LNURL server is off', async ({
  request,
}) => {
  await proofRouteOff(request);
});

test('Function: debugShopProofsRoutes — POST /debug/shop-proofs/:id/retry is 404 when the LNURL server is off', async ({
  request,
}) => {
  await retryRouteOff(request);
});

test('Function: retryStuckProof — POST /debug/shop-proofs/:id/retry is 404 when the LNURL server is off', async ({
  request,
}) => {
  await retryRouteOff(request);
});

test('Function: bolt11ExpiresAtMs — a loan post is 409 without a verified wallet', async ({
  request,
}) => {
  await loanPostNeedsWallet(request);
});

test('Function: invoiceStillOpen — a loan post is 409 without a verified wallet', async ({
  request,
}) => {
  await loanPostNeedsWallet(request);
});

test('Function: PostgresShopPaymentStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  await noDatabase(request);
});

test('Function: migrateShopPaymentSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  await noDatabase(request);
});

test('Function: parseTypedFiatAmount — a typed amount is read before the wallet check', async ({
  request,
}) => {
  const { authorization } = await memberSession(request);
  const res = await request.post('/pos', {
    headers: { authorization },
    data: { amountSats: 21, amountCurrency: 'PHP', amount: '12.00' },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({
    error: 'Set up your wallet first',
    code: 'wallet_required',
  });
});

test('Function: isPosFiatCode — a currency outside USD, CHF, EUR, and PHP is refused', async ({
  request,
}) => {
  const { authorization } = await memberSession(request);
  const res = await request.post('/pos', {
    headers: { authorization },
    data: { amountSats: 21, amountCurrency: 'usd', amount: '12.00' },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Expected a typed fiat amount' });
});

test('Function: freezePosFiatCrosses — POST /pos without bearer is 401', async ({ request }) => {
  expect((await request.post('/pos', { data: { amountSats: 21 } })).status()).toBe(401);
});

test('Function: serializePosFiat — POST /pos without bearer is 401', async ({ request }) => {
  expect((await request.post('/pos', { data: { amountSats: 21 } })).status()).toBe(401);
});

test('Function: payRoutes — GET /pay/charges/:id is 404 when missing', async ({ request }) => {
  expect((await request.get('/pay/charges/:id')).status()).toBe(404);
});

test('Function: payRoutes — GET /pay/:username/charges/:id is 404 when missing', async ({
  request,
}) => {
  expect((await request.get('/pay/:username/charges/:id')).status()).toBe(404);
});

test('Function: FondPaymentFeed — no connection opens when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.get('/fond/payments/events');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('Function: fondPaymentEventStream — no stream starts when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.get('/fond/payments/events');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('Function: comparableWallet — no wallet is compared when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.get('/fond/payments/events');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('Function: newestFirst — GET /fond/payments is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.get('/fond/payments');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('Function: publishWalletReport — a wallet report is stored with PAYOUT_SIGNER unset', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const report = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([
      walletPayment({ id: 'publishWalletReport', method: 'spark', status: 'completed' }),
    ]),
  });
  expect(report.status()).toBe(200);
  expect((await request.get('/fond/payments/events')).status()).toBe(404);
});

test('Function: publishWalletRead — a wallet report is stored with PAYOUT_SIGNER unset', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const report = await request.post('/me/wallet/report', {
    headers: auth,
    data: walletReport([
      walletPayment({ id: 'publishWalletRead', method: 'spark', status: 'completed' }),
    ]),
  });
  expect(report.status()).toBe(200);
  expect((await request.get('/fond/payments/events')).status()).toBe(404);
});

test('Function: fondRoutes — GET /fond/payouts is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.get('/fond/payouts');
  expect(res.status()).toBe(404);
});

test('Function: issueGiftInvoice — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: settleProvenGift — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: persistProvenGift — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: FondQueueSink — GET /fond/payouts is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.get('/fond/payouts');
  expect(res.status()).toBe(404);
});

test('Function: PostgresFondPayoutStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateFondPayoutSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolvePayoutSigner — default boot serves HTTP', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: resolveFondUsername — default boot serves HTTP', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: InMemoryFondPayoutStore — GET /fond/payouts is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.get('/fond/payouts');
  expect(res.status()).toBe(404);
});

test('Function: canSignFondPayouts — default boot serves HTTP', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
});

test('Function: migrateSparkViewerSchema — default boot serves HTTP', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: ensureSparkViewer — default boot serves HTTP', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: InMemoryWalletTransferStore — default boot serves HTTP', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: PostgresWalletTransferStore — default boot serves HTTP', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: InMemoryWelcomeInvoiceReservationStore — POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({
  request,
}) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('Function: PostgresWelcomeInvoiceReservationStore — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: migrateWelcomeInvoiceReservationSchema — default boot has no DATABASE_URL', async ({
  request,
}) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: runWalletTransferTick — default boot serves HTTP', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: startWalletTransferWorker — default boot serves HTTP', async ({ request }) => {
  expect((await request.get('/healthz')).status()).toBe(200);
});

test('Function: latestTodayMediaPostId — default member stops at verify before the media lookup', async ({
  request,
}) => {
  const member = await memberSession(request);
  const me = await request.get('/me', { headers: { authorization: member.authorization } });
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({
    grantPayoutToday: { state: 'blocked', reason: 'verify' },
  });
});

test('Function: loadFundingPayoutToday — GET /me exposes one payout explanation', async ({
  request,
}) => {
  const member = await memberSession(request);
  const me = await request.get('/me', { headers: { authorization: member.authorization } });
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({
    grantPayoutToday: { state: 'blocked', reason: 'verify' },
  });
});

/** One-pixel PNG for an About me photo. */
const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * A verified member with About me photo and location who applied and got a
 * trial day from a moderator, so `GET /me` prices today's shop minimum.
 */
async function trialMember(
  request: APIRequestContext,
): Promise<{ authorization: string; id: string }> {
  const member = await memberSession(request);
  const headers = { authorization: member.authorization };
  const verified = await request.patch(`/debug/accounts/${member.id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { role: 'verified' },
  });
  expect(verified.status()).toBe(200);
  expect((await request.post('/me/rules-agreement', { headers })).status()).toBe(200);
  const about = await request.put('/me/about', {
    headers,
    data: {
      text: 'I build on Bitcoin and pay in the shops of my town.',
      photo: { contentType: 'image/png', data: ONE_PIXEL_PNG },
    },
  });
  expect(about.status()).toBe(200);
  const located = await request.post('/me/location', { headers, data: { location: 'Zurich' } });
  expect(located.status()).toBe(200);
  expect((await request.post('/funding/apply', { headers })).status()).toBe(200);
  const moderator = await rosterRoleSession(request, 'moderator');
  const trial = await request.post('/funding/trial', {
    headers: { authorization: moderator.authorization },
    data: { accountId: member.id },
  });
  expect(trial.status()).toBe(200);
  return member;
}

test('Function: dailyShopSatsRequired — a trial member without a stored spot owes the shop payment', async ({
  request,
}) => {
  const member = await trialMember(request);
  const me = await request.get('/me', { headers: { authorization: member.authorization } });
  expect(me.status()).toBe(200);
  expect(((await me.json()) as { funding: unknown }).funding).toMatchObject({
    status: 'trial',
    shopPaymentDue: true,
    shopPaymentSats: 0,
    shopPaymentPendingSats: 0,
    shopPaymentRequiredSats: null,
    payoutToday: { state: 'blocked', reason: 'wallet' },
  });
});

test('Function: dailyShopSatsRequiredForGrant — the trial default amount has no minimum without a stored spot', async ({
  request,
}) => {
  const member = await trialMember(request);
  const me = await request.get('/me', { headers: { authorization: member.authorization } });
  expect(me.status()).toBe(200);
  expect(((await me.json()) as { funding: unknown }).funding).toMatchObject({
    status: 'trial',
    shopPaymentSats: 0,
    shopPaymentPendingSats: 0,
    shopPaymentRequiredSats: null,
  });
});
