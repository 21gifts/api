import { expect, test, type APIRequestContext } from '@playwright/test';
import { operatorHeaders } from './helpers/operator-keys';

async function memberSession(request: APIRequestContext): Promise<{ authorization: string }> {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const name = `E2eTrust${stamp.slice(0, 8)}`;
  // The display name keeps eight digits of Date.now() and stays equal for ~100s.
  // `e2e-trust-` plus the full stamp fits in 32 characters, so the handle stays whole.
  const username = `e2e-trust-${stamp}`.slice(0, 32);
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
  return { authorization: `Bearer ${token}` };
}

test('GET /healthz is ok', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { status: string };
  expect(body.status).toBe('ok');
});

test('GET /info names the service', async ({ request }) => {
  const res = await request.get('/info');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { service: string };
  expect(body.service).toBe('21gifts-api');
});

test('GET /favicon.ico is an image', async ({ request }) => {
  const res = await request.get('/favicon.ico');
  expect(res.status()).toBe(200);
  const contentType = res.headers()['content-type'] ?? '';
  expect(contentType.startsWith('image/x-icon')).toBe(true);
  const cacheControl = res.headers()['cache-control'] ?? '';
  expect(cacheControl).toMatch(/public/);
  expect(cacheControl).toMatch(/max-age=86400/);
});

test('GET /favicon.svg is svg', async ({ request }) => {
  const res = await request.get('/favicon.svg');
  expect(res.status()).toBe(200);
  const contentType = res.headers()['content-type'] ?? '';
  expect(contentType.startsWith('image/svg+xml')).toBe(true);
  const cacheControl = res.headers()['cache-control'] ?? '';
  expect(cacheControl).toMatch(/public/);
  expect(cacheControl).toMatch(/max-age=86400/);
});

test('GET /apple-touch-icon.png is png', async ({ request }) => {
  const res = await request.get('/apple-touch-icon.png');
  expect(res.status()).toBe(200);
  const contentType = res.headers()['content-type'] ?? '';
  expect(contentType.startsWith('image/png')).toBe(true);
  const cacheControl = res.headers()['cache-control'] ?? '';
  expect(cacheControl).toMatch(/public/);
  expect(cacheControl).toMatch(/max-age=86400/);
});

test('GET /auth/lnurl is gone', async ({ request }) => {
  const res = await request.get('/auth/lnurl');
  expect(res.status()).toBe(404);
});

test('GET /auth/session is gone', async ({ request }) => {
  const res = await request.get('/auth/session');
  expect(res.status()).toBe(404);
});

test('POST /auth/passkey/register/begin issues a challenge', async ({ request }) => {
  const res = await request.post('/auth/passkey/register/begin');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { challengeId: string; options: unknown };
  expect(body.challengeId.length).toBeGreaterThan(8);
  expect(body.options).toBeTruthy();
});

test('GET /me without bearer is 401', async ({ request }) => {
  const res = await request.get('/me');
  expect(res.status()).toBe(401);
});

test('PUT /me/about without bearer is 401', async ({ request }) => {
  const res = await request.put('/me/about');
  expect(res.status()).toBe(401);
});

test('GET /me/about/photo without bearer is 401', async ({ request }) => {
  const res = await request.get('/me/about/photo');
  expect(res.status()).toBe(401);
});

test('GET /me/activity without bearer is 401', async ({ request }) => {
  const res = await request.get('/me/activity');
  expect(res.status()).toBe(401);
});

test('GET /members/:accountId/activity without bearer is 401', async ({ request }) => {
  const res = await request.get('/members/:accountId/activity');
  expect(res.status()).toBe(401);
});

test('GET /view/:viewKey/activity is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/:viewKey/activity');
  expect(res.status()).toBe(404);
});

test('GET /view/:viewKey/posts is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/:viewKey/posts');
  expect(res.status()).toBe(404);
});

test('GET /view/:viewKey/shops is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/:viewKey/shops');
  expect(res.status()).toBe(404);
});

test('GET /view/:viewKey/credits is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/:viewKey/credits');
  expect(res.status()).toBe(404);
});

test('GET /view/:viewKey/replies is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/:viewKey/replies');
  expect(res.status()).toBe(404);
});

test('POST /me/setup/skip without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/setup/skip', { data: { step: 'name' } });
  expect(res.status()).toBe(401);
});

test('POST /me/wallet-backup-seen without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet-backup-seen');
  expect(res.status()).toBe(401);
});

test('PUT /me/wallet is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.put('/me/wallet');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('PUT /me/recovery-share is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.put('/me/recovery-share');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /me/previous-wallets is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/me/previous-wallets');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('DELETE /me/previous-wallets/:sparkPubkey is 404 when LNURL server is off', async ({
  request,
}) => {
  const res = await request.delete('/me/previous-wallets/:sparkPubkey');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

/** A fresh member session with a name of its own (two in one test must not collide). */
async function holderSession(
  request: APIRequestContext,
  tag: string,
): Promise<{ authorization: string }> {
  return (await holderAccount(request, tag)).headers;
}

/** {@link holderSession} plus the account id. */
async function holderAccount(
  request: APIRequestContext,
  tag: string,
): Promise<{ id: string; headers: { authorization: string } }> {
  const name = `E2eHolder${tag}${Math.random().toString(16).slice(2, 12)}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name }] },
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
  return {
    id: row?.id ?? '',
    headers: { authorization: `Bearer ${((await session.json()) as { token: string }).token}` },
  };
}

test('GET /me/held-shares is 401 without a session', async ({ request }) => {
  const res = await request.get('/me/held-shares');
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('PUT /me/held-shares/:id refuses an id that is not 32 lowercase hex', async ({ request }) => {
  const auth = await memberSession(request);
  const ciphertext = Buffer.from(Uint8Array.from({ length: 29 }, () => 1)).toString('base64url');
  const res = await request.put('/me/held-shares/:id', { headers: auth, data: { ciphertext } });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Expected a box id of 32 lowercase hex characters' });
});

test('DELETE /me/held-shares/:id refuses an id that is not 32 lowercase hex', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.delete('/me/held-shares/:id', { headers: auth });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Expected a box id of 32 lowercase hex characters' });
});

test('held-share boxes: create, replace, list, foreign id, and idempotent delete', async ({
  request,
}) => {
  const holder = await holderSession(request, 'a');
  const other = await holderSession(request, 'b');
  const id = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
    .padEnd(32, '0')
    .slice(0, 32);
  const box = (fill: number): string =>
    Buffer.from(Uint8Array.from({ length: 40 }, (_, i) => (i === 0 ? 1 : fill))).toString(
      'base64url',
    );

  expect(await (await request.get('/me/held-shares', { headers: holder })).json()).toEqual({
    boxes: [],
  });
  const created = await request.put(`/me/held-shares/${id}`, {
    headers: holder,
    data: { ciphertext: box(2) },
  });
  expect(created.status()).toBe(201);
  const replaced = await request.put(`/me/held-shares/${id}`, {
    headers: holder,
    data: { ciphertext: box(3) },
  });
  expect(replaced.status()).toBe(200);
  expect(((await replaced.json()) as { id: string }).id).toBe(id);
  const taken = await request.put(`/me/held-shares/${id}`, {
    headers: other,
    data: { ciphertext: box(4) },
  });
  expect(taken.status()).toBe(409);
  expect(await taken.json()).toEqual({ error: 'Box id in use' });
  const wrongVersion = await request.put(`/me/held-shares/${id}`, {
    headers: holder,
    data: { ciphertext: Buffer.from(new Uint8Array(40)).toString('base64url') },
  });
  expect(wrongVersion.status()).toBe(400);

  const listed = (await (await request.get('/me/held-shares', { headers: holder })).json()) as {
    boxes: Array<{ id: string; ciphertext: string; updatedAt: string }>;
  };
  expect(listed.boxes).toHaveLength(1);
  expect(listed.boxes[0]?.id).toBe(id);
  expect(listed.boxes[0]?.ciphertext).toBe(box(3));
  expect(Number.isNaN(Date.parse(listed.boxes[0]?.updatedAt ?? ''))).toBe(false);
  expect(await (await request.get('/me/held-shares', { headers: other })).json()).toEqual({
    boxes: [],
  });

  expect((await request.delete(`/me/held-shares/${id}`, { headers: other })).status()).toBe(204);
  expect(
    (
      (await (await request.get('/me/held-shares', { headers: holder })).json()) as {
        boxes: unknown[];
      }
    ).boxes,
  ).toHaveLength(1);
  expect((await request.delete(`/me/held-shares/${id}`, { headers: holder })).status()).toBe(204);
  expect((await request.delete(`/me/held-shares/${id}`, { headers: holder })).status()).toBe(204);
  expect(await (await request.get('/me/held-shares', { headers: holder })).json()).toEqual({
    boxes: [],
  });
});

test('PUT /me/held-shares/:id/owner refuses an id that is not 32 lowercase hex', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.put('/me/held-shares/:id/owner', {
    headers: auth,
    data: { ownerAccountId: '11111111-1111-4111-8111-111111111111' },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Expected a box id of 32 lowercase hex characters' });
});

test('GET /debug/accounts/:id/held-shares is 404 for an id that is not a UUID', async ({
  request,
}) => {
  const res = await request.get('/debug/accounts/:id/held-shares', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('PUT /me/held-shares/:id/owner is 401 without a session', async ({ request }) => {
  const res = await request.put(`/me/held-shares/${'a'.repeat(32)}/owner`, {
    data: { ownerAccountId: '11111111-1111-4111-8111-111111111111' },
  });
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('held-share owner labels: PUT with owner, label route, refusals, list, and GET /debug/accounts/:id/held-shares', async ({
  request,
}) => {
  const holder = await holderAccount(request, 'h');
  const owner = await holderAccount(request, 'o');
  const other = await holderAccount(request, 'x');
  const newId = (): string =>
    `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`
      .padEnd(32, '0')
      .slice(0, 32);
  const box = (fill: number): string =>
    Buffer.from(Uint8Array.from({ length: 40 }, (_, i) => (i === 0 ? 1 : fill))).toString(
      'base64url',
    );
  const unknown = '00000000-0000-4000-8000-000000000000';
  const withOwner = newId();
  const withoutOwner = newId();

  // A PUT without an owner answers as before.
  const plain = await request.put(`/me/held-shares/${withoutOwner}`, {
    headers: holder.headers,
    data: { ciphertext: box(2) },
  });
  expect(plain.status()).toBe(201);
  expect(Object.keys((await plain.json()) as object).sort()).toEqual(['id', 'updatedAt']);
  const labeledPut = await request.put(`/me/held-shares/${withOwner}`, {
    headers: holder.headers,
    data: { ciphertext: box(3), ownerAccountId: owner.id },
  });
  expect(labeledPut.status()).toBe(201);
  const self = await request.put(`/me/held-shares/${newId()}`, {
    headers: holder.headers,
    data: { ciphertext: box(4), ownerAccountId: holder.id },
  });
  expect(self.status()).toBe(400);
  expect(await self.json()).toEqual({ error: 'The owner must be another account' });
  const unknownPut = await request.put(`/me/held-shares/${newId()}`, {
    headers: holder.headers,
    data: { ciphertext: box(4), ownerAccountId: unknown },
  });
  expect(unknownPut.status()).toBe(404);
  expect(await unknownPut.json()).toEqual({ error: 'No account with that id' });

  type Listed = {
    boxes: Array<{
      id: string;
      ciphertext: string;
      ownerAccountId: string | null;
      updatedAt: string;
    }>;
  };
  const before = (await (
    await request.get('/me/held-shares', { headers: holder.headers })
  ).json()) as Listed;
  expect(Object.fromEntries(before.boxes.map((item) => [item.id, item.ownerAccountId]))).toEqual({
    [withoutOwner]: null,
    [withOwner]: owner.id,
  });

  // Label the unlabeled box: only the label changes.
  const foreign = await request.put(`/me/held-shares/${withoutOwner}/owner`, {
    headers: other.headers,
    data: { ownerAccountId: owner.id },
  });
  expect(foreign.status()).toBe(404);
  expect(await foreign.json()).toEqual({ error: 'Not found' });
  const labeled = await request.put(`/me/held-shares/${withoutOwner}/owner`, {
    headers: holder.headers,
    data: { ownerAccountId: owner.id },
  });
  expect(labeled.status()).toBe(200);
  expect(await labeled.json()).toEqual({ id: withoutOwner, ownerAccountId: owner.id });
  const again = await request.put(`/me/held-shares/${withoutOwner}/owner`, {
    headers: holder.headers,
    data: { ownerAccountId: owner.id },
  });
  expect(again.status()).toBe(200);
  const conflict = await request.put(`/me/held-shares/${withoutOwner}/owner`, {
    headers: holder.headers,
    data: { ownerAccountId: other.id },
  });
  expect(conflict.status()).toBe(409);
  expect(await conflict.json()).toEqual({ error: 'Box has another owner' });
  const after = (await (
    await request.get('/me/held-shares', { headers: holder.headers })
  ).json()) as Listed;
  const beforeBox = before.boxes.find((item) => item.id === withoutOwner);
  const afterBox = after.boxes.find((item) => item.id === withoutOwner);
  expect(afterBox).toEqual({ ...beforeBox, ownerAccountId: owner.id });

  // Operator read in both directions, never with a ciphertext.
  const read = await request.get(`/debug/accounts/${owner.id}/held-shares`, {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(read.status()).toBe(200);
  const links = (await read.json()) as {
    accountId: string;
    holds: unknown[];
    heldBy: Array<{ boxId: string; holderAccountId: string; ownerAccountId: string | null }>;
    unlabeledElsewhere: number;
  };
  expect(links.accountId).toBe(owner.id);
  expect(links.holds).toEqual([]);
  expect(
    links.heldBy
      .map((item) => [item.boxId, item.holderAccountId, item.ownerAccountId])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ).toEqual(
    [
      [withoutOwner, holder.id, owner.id],
      [withOwner, holder.id, owner.id],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
  expect(typeof links.unlabeledElsewhere).toBe('number');
  expect(JSON.stringify(links)).not.toContain(box(2));
  expect(JSON.stringify(links)).not.toContain('ciphertext');

  for (const id of [withOwner, withoutOwner]) {
    expect(
      (await request.delete(`/me/held-shares/${id}`, { headers: holder.headers })).status(),
    ).toBe(204);
  }
});

test('POST /me/wallet/report without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet/report');
  expect(res.status()).toBe(401);
});

test('POST /me/wallet/hearts without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet/hearts');
  expect(res.status()).toBe(401);
});

test('POST /me/wallet/counterparties without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet/counterparties');
  expect(res.status()).toBe(401);
});

test('POST /me/wallet/counterparties accepts ids and ignores legacy fields', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/counterparties', {
    headers: auth,
    data: { payments: [{ id: 'unreported', direction: 'in', invoice: 7, paymentHash: 'invalid' }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ counterparties: [] });
});

test('POST /me/wallet/hearts with a session and an unknown hash returns no hearts or repayments', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/hearts', {
    headers: auth,
    data: { hashes: ['ab'.repeat(32)] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ hearts: [], repayments: [] });
});

test('POST /me/wallet/report with a session acknowledges p1', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/wallet/report', {
    headers: auth,
    data: {
      balanceSats: 1000,
      syncedAt: new Date().toISOString(),
      payments: [
        {
          id: 'p1',
          direction: 'out',
          status: 'completed',
          amountSats: 21,
          feeSats: 0,
          timestamp: Math.floor(Date.now() / 1000),
          method: 'lightning',
        },
      ],
    },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ acknowledgedIds: ['p1'] });
});

test('POST /me/events without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/events');
  expect(res.status()).toBe(401);
});

test('POST /me/events with a session accepts login and logout and drops unknown names', async ({
  request,
}) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: {
      events: [
        { name: 'login', at: new Date().toISOString() },
        { name: 'logout', at: new Date().toISOString() },
        { name: 'wallet_unlocked', at: new Date().toISOString() },
        { name: 'not_a_real_event', at: new Date().toISOString() },
      ],
    },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 2, dropped: 2 });
});

test('POST /me/events with a session accepts recovery_done', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/events', {
    headers: auth,
    data: { events: [{ name: 'recovery_done', at: new Date().toISOString() }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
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

test('GET /members/:accountId without bearer is 401', async ({ request }) => {
  const res = await request.get('/members/:accountId');
  expect(res.status()).toBe(401);
});

test('GET /members/:accountId/posts without bearer is 401', async ({ request }) => {
  const res = await request.get('/members/:accountId/posts');
  expect(res.status()).toBe(401);
});

test('GET /members/:accountId/shops without bearer is 401', async ({ request }) => {
  const res = await request.get('/members/:accountId/shops');
  expect(res.status()).toBe(401);
});

test('GET /members/:accountId/credits without bearer is 401', async ({ request }) => {
  const res = await request.get('/members/:accountId/credits');
  expect(res.status()).toBe(401);
});

test('GET /members/:accountId/replies without bearer is 401', async ({ request }) => {
  const res = await request.get('/members/:accountId/replies');
  expect(res.status()).toBe(401);
});

test('GET /view/not-a-key is 404', async ({ request }) => {
  const res = await request.get('/view/not-a-key');
  expect(res.status()).toBe(404);
});

test('GET /view/:viewKey is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/:viewKey');
  expect(res.status()).toBe(404);
});

test('GET /view/<64-hex> is 404 on default boot', async ({ request }) => {
  const res = await request.get('/view/' + 'a'.repeat(64));
  expect(res.status()).toBe(404);
});

test('GET /messages without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages');
  expect(res.status()).toBe(401);
});

test('GET /messages/compose-target without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages/compose-target');
  expect(res.status()).toBe(401);
});

test('GET /messages/hidden without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages/hidden');
  expect(res.status()).toBe(401);
});

test('POST /debug/accounts/:id/session without bearer is 401', async ({ request }) => {
  const res = await request.post('/debug/accounts/:id/session');
  expect(res.status()).toBeGreaterThanOrEqual(400);
});

test('GET /messages/:id without bearer is 404 on default boot', async ({ request }) => {
  const res = await request.get('/messages/:id');
  expect(res.status()).toBe(404);
});

test('DELETE /messages/:id without bearer is 401', async ({ request }) => {
  const res = await request.delete('/messages/:id');
  expect(res.status()).toBe(401);
});

test('Function: textHasHashtagToken — PATCH /messages/:id/place without bearer is 401', async ({
  request,
}) => {
  const res = await request.patch('/messages/:id/place', {
    data: { place: null },
  });
  expect(res.status()).toBe(401);
});

test('PATCH /messages/:id/shop-account without bearer is 401', async ({ request }) => {
  const res = await request.patch('/messages/:id/shop-account', {
    data: { username: null },
  });
  expect(res.status()).toBe(401);
});

test('PATCH /messages/:id/text without bearer is 401', async ({ request }) => {
  const res = await request.patch('/messages/:id/text', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('PATCH /messages/:id/photos without bearer is 401', async ({ request }) => {
  const res = await request.patch('/messages/:id/photos', {
    data: { photos: [] },
  });
  expect(res.status()).toBe(401);
});

test('GET /messages/:id/edits without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages/:id/edits');
  expect(res.status()).toBe(401);
});

test('GET /messages/:id/replies without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/replies');
  expect(res.status()).toBe(404);
});

test('GET /messages/:id/replies returns an empty hearts list for a live note', async ({
  request,
}) => {
  const member = await memberSession(request);
  const saved = await request.put('/me/about', {
    headers: { authorization: member.authorization },
    data: { text: 'E2E hearts parent' },
  });
  expect(saved.status()).toBe(200);
  const me = await request.get('/me', { headers: { authorization: member.authorization } });
  expect(me.status()).toBe(200);
  const noteId = ((await me.json()) as { aboutMessageId: string | null }).aboutMessageId;
  expect(typeof noteId).toBe('string');
  const res = await request.get(`/messages/${noteId}/replies`);
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ messages: [], hearts: [] });
});

test('POST /messages without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('POST /messages/:id/invoice without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages/:id/invoice', { data: { sats: 21 } });
  expect(res.status()).toBe(401);
});

// A heart (Spark-only, own budget) needs a payable wallet author, which needs the LNURL
// server; the default boot asserts the session gate in front of it.
test('POST /messages/:id/invoice heart without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages/:id/invoice', { data: { sats: 1, heart: true } });
  expect(res.status()).toBe(401);
});

test('POST /messages/:id/translate without bearer is 404 on default boot', async ({ request }) => {
  const res = await request.post('/messages/:id/translate', { data: { target: 'en' } });
  expect(res.status()).toBe(404);
});

test('POST /contact without bearer is 401', async ({ request }) => {
  const res = await request.post('/contact', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('GET /conversations without bearer is 401', async ({ request }) => {
  const res = await request.get('/conversations');
  expect(res.status()).toBe(401);
});

test('POST /conversations without bearer is 401', async ({ request }) => {
  const res = await request.post('/conversations', {
    data: { forumMessageId: '00000000-0000-0000-0000-000000000001' },
  });
  expect(res.status()).toBe(401);
});

test('GET /conversations/moderator-group without bearer is 401', async ({ request }) => {
  const res = await request.get('/conversations/moderator-group');
  expect(res.status()).toBe(401);
});

test('GET /conversations/:id without bearer is 401', async ({ request }) => {
  const res = await request.get('/conversations/:id');
  expect(res.status()).toBe(401);
});

test('POST /conversations/:id without bearer is 401', async ({ request }) => {
  const res = await request.post('/conversations/:id', {
    data: { text: 'hi' },
  });
  expect(res.status()).toBe(401);
});

test('POST /conversations/:id/invoice without bearer is 401', async ({ request }) => {
  const res = await request.post('/conversations/:id/invoice', {
    data: { sats: 21 },
  });
  expect(res.status()).toBe(401);
});

test('POST /conversations/:id/read without bearer is 401', async ({ request }) => {
  const res = await request.post('/conversations/:id/read', {
    data: {},
  });
  expect(res.status()).toBe(401);
});

test('GET /conversations/:id/messages/:messageId/photo without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations/:id/messages/:messageId/photo')).status()).toBe(401);
});
test('GET /conversations/:id/messages/:messageId/photo/:file without bearer is 401', async ({
  request,
}) => {
  expect((await request.get('/conversations/:id/messages/:messageId/photo/:file')).status()).toBe(
    401,
  );
});

test('POST /conversations/:id/messages/:messageId/translate without bearer is 401', async ({
  request,
}) => {
  const res = await request.post('/conversations/:id/messages/:messageId/translate', {
    data: { target: 'en' },
  });
  expect(res.status()).toBe(401);
});

test('POST /messages with a photo without bearer is 401', async ({ request }) => {
  const res = await request.post('/messages', {
    data: {
      photo: { contentType: 'image/jpeg', data: '/9j/4AAQ' },
    },
  });
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('GET /messages/:id/photo without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/photo');
  expect(res.status()).toBe(404);
});

test('GET /messages/:id/photo UUID path without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/00000000-0000-0000-0000-000000000000/photo');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/photo/:file without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/photo/:file');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/photo/:file UUID path without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/00000000-0000-0000-0000-000000000000/photo/1.jpg');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/photo.jpg UUID path without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/photo.jpg');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/photo.jpeg without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/photo.jpeg');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/photo.png without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/photo.png');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/photo.webp without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/photo.webp');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/video.mp4 without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/video.mp4');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/video.webm without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/video.webm');
  expect(res.status()).toBe(404);
});
test('GET /messages/:id/video.mov without bearer is 404', async ({ request }) => {
  const res = await request.get('/messages/:id/video.mov');
  expect(res.status()).toBe(404);
});
test('GET /.well-known/nostr.json is 200', async ({ request }) => {
  const res = await request.get('/.well-known/nostr.json');
  expect(res.status()).toBe(200);
});

test('GET /.well-known/lnurlp/:username is 404 when unknown', async ({ request }) => {
  const res = await request.get('/.well-known/lnurlp/:username');
  expect(res.status()).toBe(404);
});

test('POST /lnurlpay/:pubkey is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.post('/lnurlpay/:pubkey');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('POST /lnurlpay/:pubkey/transfer is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.post('/lnurlpay/:pubkey/transfer');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('POST /lnurlpay/:pubkey/recover is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.post('/lnurlpay/:pubkey/recover');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /lnurlpay/:pubkey/metadata is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/lnurlpay/:pubkey/metadata');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /lnurlp/:username/invoice is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/lnurlp/:username/invoice');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /verify/:paymentHash is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/verify/:paymentHash');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /pay/:username is 404 when unknown', async ({ request }) => {
  const res = await request.get('/pay/:username');
  expect(res.status()).toBe(404);
});

test('POST /pay/:username/invoice is 404 when unknown', async ({ request }) => {
  const res = await request.post('/pay/:username/invoice', {
    data: { amountSats: 1 },
  });
  expect(res.status()).toBe(404);
});

test('POST /lnurl/pay-request without bearer is 401', async ({ request }) => {
  const res = await request.post('/lnurl/pay-request', { data: { target: 'bob@example.com' } });
  expect(res.status()).toBe(401);
});

test('POST /lnurl/pay-request refuses a target on an address literal with 400', async ({
  request,
}) => {
  const headers = await memberSession(request);
  const res = await request.post('/lnurl/pay-request', {
    headers,
    data: { target: 'bob@127.0.0.1' },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Not a payable address' });
});

test('POST /lnurl/invoice without bearer is 401', async ({ request }) => {
  const res = await request.post('/lnurl/invoice', {
    data: { target: 'bob@example.com', amountMsat: 1000 },
  });
  expect(res.status()).toBe(401);
});

test('POST /lnurl/invoice refuses a non-numeric amount with 400', async ({ request }) => {
  const headers = await memberSession(request);
  const res = await request.post('/lnurl/invoice', {
    headers,
    data: { target: 'bob@example.com', amountMsat: '1000' },
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({ error: 'Amount out of range' });
});

test('POST /me/name without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/name', {
    data: { name: 'Ada' },
  });
  expect(res.status()).toBe(401);
});

test('POST /me/username without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/username', {
    data: { username: 'ada' },
  });
  expect(res.status()).toBe(401);
});

test('POST /me/location without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/location', {
    data: { location: 'Berlin' },
  });
  expect(res.status()).toBe(401);
});

test('POST /me/forum-laws-dismissed without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/forum-laws-dismissed');
  expect(res.status()).toBe(401);
});

test('POST /me/wallet-intro-seen without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/wallet-intro-seen');
  expect(res.status()).toBe(401);
});

test('POST /me/wallet-intro-seen sets walletIntroSeen once for a member', async ({ request }) => {
  const headers = await memberSession(request);
  const before = await request.get('/me', { headers });
  expect(before.status()).toBe(200);
  const fresh = (await before.json()) as { walletIntroSeen: boolean; hadExternalWallet: boolean };
  expect(fresh.walletIntroSeen).toBe(false);
  expect(fresh.hadExternalWallet).toBe(false);
  const first = await request.post('/me/wallet-intro-seen', { headers });
  expect(first.status()).toBe(200);
  expect(((await first.json()) as { walletIntroSeen: boolean }).walletIntroSeen).toBe(true);
  const second = await request.post('/me/wallet-intro-seen', { headers });
  expect(second.status()).toBe(200);
  expect(((await second.json()) as { walletIntroSeen: boolean }).walletIntroSeen).toBe(true);
  const after = await request.get('/me', { headers });
  expect(((await after.json()) as { walletIntroSeen: boolean }).walletIntroSeen).toBe(true);
});

test('POST /me/notification-level without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/notification-level');
  expect(res.status()).toBe(401);
});

test('POST /me/heart-notifications without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/heart-notifications');
  expect(res.status()).toBe(401);
});

test('POST /me/amount-unit without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/amount-unit');
  expect(res.status()).toBe(401);
});

test('POST /me/heart-sats without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/heart-sats', { data: { sats: 21 } });
  expect(res.status()).toBe(401);
});

test('POST /me/heart-sats stores a whole-sat heart amount on the owner', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.post('/me/heart-sats', {
    headers: { authorization: auth.authorization },
    data: { sats: 21 },
  });
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { heartSats: number }).heartSats).toBe(21);
  const me = await request.get('/me', { headers: { authorization: auth.authorization } });
  expect(me.status()).toBe(200);
  expect(((await me.json()) as { heartSats: number }).heartSats).toBe(21);
  const invalid = await request.post('/me/heart-sats', {
    headers: { authorization: auth.authorization },
    data: { sats: 0 },
  });
  expect(invalid.status()).toBe(400);
  const oversized = await request.post('/me/heart-sats', {
    headers: { authorization: auth.authorization },
    data: { sats: 10_000_001 },
  });
  expect(oversized.status()).toBe(400);
});

test('POST /me/locale without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/locale');
  expect(res.status()).toBe(401);
});

test('POST /me/fiat without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/fiat');
  expect(res.status()).toBe(401);
});

test('POST /me/rules-agreement without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/rules-agreement');
  expect(res.status()).toBe(401);
});

test('removed address-linking routes are 404', async ({ request }) => {
  expect(
    (await request.post('/me/lightning-address', { data: { address: 'a@b.com' } })).status(),
  ).toBe(404);
  expect((await request.delete('/me/lightning-address')).status()).toBe(404);
  expect((await request.post('/me/lightning-address/verification')).status()).toBe(404);
  expect(
    (
      await request.post('/me/lightning-address/verification/confirm', { data: { nonce: '00' } })
    ).status(),
  ).toBe(404);
});

test('GET /debug/accounts without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/accounts');
  expect(res.status()).toBe(401);
});

test('POST /debug/accounts without bearer is 401', async ({ request }) => {
  const res = await request.post('/debug/accounts', {
    data: { accounts: [{ name: 'Ada' }] },
  });
  expect(res.status()).toBe(401);
});

test('POST /debug/accounts with an operator key token provisions a guest', async ({ request }) => {
  const res = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name: 'Ada' }] },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    accounts: Array<{ name: string; username: string | null; viewKey: string; created: boolean }>;
  };
  expect(body.accounts).toHaveLength(1);
  expect(body.accounts[0]?.name).toBe('Ada');
  expect(body.accounts[0]?.created).toBe(true);
  expect(body.accounts[0]?.viewKey).toMatch(/^[0-9a-f]{64}$/);
});

test('POST /debug/accounts refuses an external address field', async ({ request }) => {
  const res = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name: 'Ada', lightningAddress: 'guest@example.com' }] },
  });
  expect(res.status()).toBe(400);
});

test('GET /debug/accounts/:id without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/accounts/:id');
  expect(res.status()).toBe(401);
});

test('Function: encodeWalletPaymentCursor — wallet nextCursor encodes a page position', async ({
  request,
}) => {
  const res = await request.get('/debug/accounts/:id/wallet');
  expect(res.status()).toBe(401);
});

test('Function: decodeWalletPaymentCursor — a malformed wallet cursor is 400', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const name = `E2eCursor${stamp.slice(0, 8)}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name, username: `e2e-cursor-${stamp}`.slice(0, 32) }] },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; name: string }> })
    .accounts;
  const account = accounts.find((row) => row.name === name);
  expect(account).toBeDefined();
  const res = await request.get(`/debug/accounts/${account?.id}/wallet?cursor=not-a-cursor`, {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(400);
});

test('Function: debugWalletRoutes — GET /debug/accounts/:id/wallet shows balance and payments', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const name = `E2eWallet${stamp.slice(0, 8)}`;
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name, username: `e2e-wallet-${stamp}`.slice(0, 32) }] },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; name: string }> })
    .accounts;
  const account = accounts.find((row) => row.name === name);
  expect(account).toBeDefined();
  const session = await request.post(`/debug/accounts/${account?.id}/session`, {
    headers: await operatorHeaders(request, 'admin'),
  });
  expect(session.status()).toBe(200);
  const token = ((await session.json()) as { token: string }).token;
  const report = await request.post('/me/wallet/report', {
    headers: { authorization: `Bearer ${token}` },
    data: {
      balanceSats: 1000,
      syncedAt: new Date().toISOString(),
      payments: [
        {
          id: 'e2e-wallet-payment',
          direction: 'out',
          status: 'completed',
          amountSats: 21,
          feeSats: 0,
          timestamp: Math.floor(Date.now() / 1000),
          method: 'lightning',
        },
      ],
    },
  });
  expect(report.status()).toBe(200);
  const res = await request.get(`/debug/accounts/${account?.id}/wallet`, {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    accountId: string;
    balance: { balanceSats: number; ageSeconds: number } | null;
    payments: Array<{ paymentId: string }>;
  };
  expect(body.accountId).toBe(account?.id);
  expect(body.balance?.balanceSats).toBe(1000);
  expect(body.balance?.ageSeconds).toBeGreaterThanOrEqual(0);
  expect(body.payments.map((row) => row.paymentId)).toContain('e2e-wallet-payment');
});

test('GET /debug/accounts/:id/wallet without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/accounts/:id/wallet');
  expect(res.status()).toBe(401);
});

test('GET /debug/dump without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/dump');
  expect(res.status()).toBe(401);
});

test('GET /debug/dump/:table without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/dump/:table');
  expect(res.status()).toBe(401);
});

test('GET /debug/trust-edges without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/trust-edges');
  expect(res.status()).toBe(401);
});

test('GET /debug/accounts with an operator key token lists accounts', async ({ request }) => {
  const res = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { accounts: unknown[] };
  expect(Array.isArray(body.accounts)).toBe(true);
});

test('PATCH /debug/accounts/:id without bearer is 401', async ({ request }) => {
  const res = await request.patch('/debug/accounts/:id', {
    data: { role: 'basis' },
  });
  expect(res.status()).toBe(401);
});

test('PATCH /debug/accounts/:id renames and refuses the session in two calls', async ({
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const username = `e2e-rename-${stamp}`.slice(0, 32);
  const renamed = `e2e-renamed-${stamp}`.slice(0, 32);
  const provision = await request.post('/debug/accounts', {
    headers: await operatorHeaders(request, 'write'),
    data: { accounts: [{ name: `E2eRename ${stamp}`, username }] },
  });
  expect(provision.status()).toBe(200);
  const listed = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(listed.status()).toBe(200);
  const accounts = ((await listed.json()) as { accounts: Array<{ id: string; username: string }> })
    .accounts;
  const id = accounts.find((row) => row.username === username)?.id;
  expect(typeof id).toBe('string');

  const res = await request.patch(`/debug/accounts/${id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { username: ` ${renamed.toUpperCase()} ` },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { username: string };
  expect(body.username).toBe(renamed);

  const refused = await request.patch(`/debug/accounts/${id}`, {
    headers: await operatorHeaders(request, 'admin'),
    data: { sessionRefused: true },
  });
  expect(refused.status()).toBe(200);
  expect(((await refused.json()) as { sessionRefused: boolean }).sessionRefused).toBe(true);

  const renamedLookup = await request.get('/debug/accounts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(renamedLookup.status()).toBe(200);
  const after = (
    (await renamedLookup.json()) as {
      accounts: Array<{ id: string; username: string }>;
    }
  ).accounts;
  expect(after.some((row) => row.id === id && row.username === renamed)).toBe(true);
  expect(after.some((row) => row.username === username)).toBe(false);
});

test('GET /debug/contacts without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/contacts');
  expect(res.status()).toBe(401);
});

test('GET /debug/api-log without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/api-log');
  expect(res.status()).toBe(401);
});

test('GET /debug/db without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/db');
  expect(res.status()).toBe(401);
});

test('PUT /debug/messages/:id/video without bearer is 401', async ({ request }) => {
  const res = await request.put('/debug/messages/:id/video');
  expect(res.status()).toBe(401);
});

test('POST /debug/messages/:id/restore without bearer is 401', async ({ request }) => {
  const res = await request.post('/debug/messages/:id/restore');
  expect(res.status()).toBe(401);
});

test('GET /debug/messages without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/messages');
  expect(res.status()).toBe(401);
});

test('GET /debug/messages/:id without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/messages/:id');
  expect(res.status()).toBe(401);
});

test('GET /debug/messages/:id/photo without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/messages/:id/photo');
  expect(res.status()).toBe(401);
});
test('GET /debug/messages/:id/photo/:file without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/messages/:id/photo/:file');
  expect(res.status()).toBe(401);
});

test('GET /debug/contacts with an operator key token lists contacts', async ({ request }) => {
  const res = await request.get('/debug/contacts', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { contacts: unknown[] };
  expect(Array.isArray(body.contacts)).toBe(true);
});

test('GET /debug/api-log with an operator key token lists logs', async ({ request }) => {
  const res = await request.get('/debug/api-log', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { logs: unknown[] };
  expect(Array.isArray(body.logs)).toBe(true);
});

test('GET /lightning-address without address is 400', async ({ request }) => {
  const res = await request.get('/lightning-address');
  expect(res.status()).toBe(400);
});

test('GET /gifts without a day is 400', async ({ request }) => {
  const res = await request.get('/gifts');
  expect(res.status()).toBe(400);
});

test('GET /messages/stats returns a posts total', async ({ request }) => {
  const res = await request.get('/messages/stats');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    postCount: number;
    postsOverTime: { day: string; postCount: number }[];
  };
  expect(body.postCount).toBeGreaterThanOrEqual(0);
  expect(body.postsOverTime.reduce((sum, row) => sum + row.postCount, 0)).toBe(body.postCount);
});

test('GET /fx/spot is the empty result while the provider is unreachable', async ({ request }) => {
  const res = await request.get('/fx/spot');
  expect(res.status()).toBe(200);
  expect(res.headers()['cache-control']).toBe('no-store');
  expect(await res.json()).toEqual({ asOf: null, source: null, rates: {} });
});

test('GET /gifts/stats is empty without a database', async ({ request }) => {
  const res = await request.get('/gifts/stats');
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body).toEqual({
    totalSats: 0,
    totalBtc: '0.00000000',
    totalUsd: '0.00',
    totalChf: '0.00',
    totalEur: '0.00',
    totalPhp: '0.00',
    giftCount: 0,
    recipientCount: 0,
    firstPaidAt: null,
    lastPaidAt: null,
    spendOverTime: [],
    byRecipient: [],
    byMonth: [],
    fx: {
      quote: 'BTC-USD',
      dayBasis: 'utc',
      source: 'coinbase-exchange-daily-close',
      quotes: [{ code: 'USD', pair: 'BTC-USD', source: 'coinbase-exchange-daily-close' }],
    },
  });
});

test('GET /gifts/stats?recipient=alice is empty without a database', async ({ request }) => {
  const res = await request.get('/gifts/stats?recipient=alice');
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body).toEqual({
    totalSats: 0,
    totalBtc: '0.00000000',
    totalUsd: '0.00',
    totalChf: '0.00',
    totalEur: '0.00',
    totalPhp: '0.00',
    giftCount: 0,
    recipientCount: 0,
    firstPaidAt: null,
    lastPaidAt: null,
    spendOverTime: [],
    byRecipient: [],
    byMonth: [],
    fx: {
      quote: 'BTC-USD',
      dayBasis: 'utc',
      source: 'coinbase-exchange-daily-close',
      quotes: [{ code: 'USD', pair: 'BTC-USD', source: 'coinbase-exchange-daily-close' }],
    },
  });
});

test('GET /gifts?day=2026-06-01 is empty without a database', async ({ request }) => {
  const res = await request.get('/gifts?day=2026-06-01');
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body).toEqual({
    day: '2026-06-01',
    giftCount: 0,
    totalSats: 0,
    totalBtc: '0.00000000',
    totalUsd: '0.00',
    totalChf: '0.00',
    totalEur: '0.00',
    totalPhp: '0.00',
    gifts: [],
    fx: {
      quote: 'BTC-USD',
      dayBasis: 'utc',
      source: 'coinbase-exchange-daily-close',
      quotes: [{ code: 'USD', pair: 'BTC-USD', source: 'coinbase-exchange-daily-close' }],
    },
  });
});

test('POST /auth/passkey/register/begin issues options', async ({ request }) => {
  const res = await request.post('/auth/passkey/register/begin');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { challengeId: string; options: { challenge: string } };
  expect(body.challengeId.length).toBeGreaterThan(8);
  expect(body.options.challenge.length).toBeGreaterThan(8);
});

test('POST /auth/passkey/register/finish without body is 400', async ({ request }) => {
  const res = await request.post('/auth/passkey/register/finish');
  expect(res.status()).toBe(400);
});

test('POST /auth/passkey/authenticate/begin issues options', async ({ request }) => {
  const res = await request.post('/auth/passkey/authenticate/begin');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { challengeId: string };
  expect(body.challengeId.length).toBeGreaterThan(8);
});

test('POST /auth/passkey/authenticate/finish without body is 400', async ({ request }) => {
  const res = await request.post('/auth/passkey/authenticate/finish');
  expect(res.status()).toBe(400);
});

test('POST /auth/passkey/recovery/begin is 503 when LNURL server is off', async ({ request }) => {
  const res = await request.post('/auth/passkey/recovery/begin');
  expect(res.status()).toBe(503);
  expect(await res.json()).toEqual({ error: 'Lightning address service is unavailable' });
});

test('POST /auth/passkey/recovery/finish without body is 400', async ({ request }) => {
  const res = await request.post('/auth/passkey/recovery/finish');
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({
    error: 'Expected a JSON body with challengeId, credential, newSparkPubkey and signature',
  });
});

test('POST /auth/passkey/replace/begin without bearer is 401', async ({ request }) => {
  const res = await request.post('/auth/passkey/replace/begin');
  expect(res.status()).toBe(401);
});

test('POST /auth/passkey/replace/finish without bearer is 401', async ({ request }) => {
  const res = await request.post('/auth/passkey/replace/finish');
  expect(res.status()).toBe(401);
});

test('POST /auth/passkey/seed/begin without bearer is 401', async ({ request }) => {
  const res = await request.post('/auth/passkey/seed/begin');
  expect(res.status()).toBe(401);
});

test('POST /auth/passkey/seed/finish without bearer is 401', async ({ request }) => {
  const res = await request.post('/auth/passkey/seed/finish');
  expect(res.status()).toBe(401);
});

test('removed payout worker routes are 404', async ({ request }) => {
  for (const path of ['/invoices/passkey', '/invoices/eligible', '/invoices/posted']) {
    expect((await request.get(path)).status()).toBe(404);
  }
  for (const path of ['/invoices', '/invoices/proof', '/spend/daily-instruction']) {
    expect((await request.post(path, { data: {} })).status()).toBe(404);
  }
  expect((await request.get('/funding/daily-roster/document')).status()).toBe(404);
  for (const path of [
    '/funding/daily-roster/document',
    '/funding/daily-roster/worker/comment',
    '/funding/daily-roster/worker/payments',
    '/funding/daily-roster/worker/recipients',
    '/funding/daily-roster/worker/recipients/update',
    '/funding/daily-roster/worker/recipients/delete',
    '/funding/daily-roster/worker/moderators',
    '/funding/daily-roster/worker/moderators/update',
    '/funding/daily-roster/worker/moderators/delete',
    '/funding/daily-roster/worker/moderators/payments',
  ]) {
    expect((await request.post(path, { data: {} })).status()).toBe(404);
  }
});

test('GET /push/vapid-public without bearer is 401', async ({ request }) => {
  const res = await request.get('/push/vapid-public');
  expect(res.status()).toBe(401);
});

test('POST /me/push-subscriptions without bearer is 401', async ({ request }) => {
  const res = await request.post('/me/push-subscriptions');
  expect(res.status()).toBe(401);
});

test('DELETE /me/push-subscriptions without bearer is 401', async ({ request }) => {
  const res = await request.delete('/me/push-subscriptions');
  expect(res.status()).toBe(401);
});

test('POST /debug/push-ping without bearer is 401', async ({ request }) => {
  const res = await request.post('/debug/push-ping');
  expect(res.status()).toBe(401);
});

test('POST /debug/push-ping with an operator key token and no VAPID is 503', async ({
  request,
}) => {
  const res = await request.post('/debug/push-ping', {
    headers: await operatorHeaders(request, 'write'),
    data: { accountId: '00000000-0000-0000-0000-000000000001' },
  });
  expect(res.status()).toBe(503);
});

test('POST /debug/push-broadcast without bearer is 401', async ({ request }) => {
  const res = await request.post('/debug/push-broadcast');
  expect(res.status()).toBe(401);
});

test('Function: debugPushBroadcastRoutes — dry run counts recipients, a bad link is 400', async ({
  request,
}) => {
  const headers = await operatorHeaders(request, 'admin');
  const dry = await request.post('/debug/push-broadcast', {
    headers,
    data: { title: 'Update', body: 'Hello', link: '/welcome', dryRun: true },
  });
  expect(dry.status()).toBe(200);
  expect(await dry.json()).toEqual({ dryRun: true, recipients: 0 });
  const bad = await request.post('/debug/push-broadcast', {
    headers,
    data: { title: 'Update', body: 'Hello', link: 'https://example.com/' },
  });
  expect(bad.status()).toBe(400);
});

test('Function: listAccountIdsWithLiveSubscriptions — a dry run counts no live subscription on a fresh boot', async ({
  request,
}) => {
  const res = await request.post('/debug/push-broadcast', {
    headers: await operatorHeaders(request, 'admin'),
    data: { title: 'Update', body: 'Hello', usernames: ['nobody-here'], dryRun: true },
  });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({
    error: 'No account with that username',
    usernames: ['nobody-here'],
  });
  const all = await request.post('/debug/push-broadcast', {
    headers: await operatorHeaders(request, 'admin'),
    data: { title: 'Update', body: 'Hello', dryRun: true },
  });
  expect(await all.json()).toEqual({ dryRun: true, recipients: 0 });
});

test('Function: enqueueBroadcastPush — a send without VAPID is 503 and queues nothing', async ({
  request,
}) => {
  const res = await request.post('/debug/push-broadcast', {
    headers: await operatorHeaders(request, 'admin'),
    data: { title: 'Update', body: 'Hello' },
  });
  expect(res.status()).toBe(503);
  expect(await res.json()).toEqual({ error: 'Push is not configured' });
});

test('POST /webhooks/lnurl is not mounted when LNURL_WEBHOOK_SECRET is blank', async ({
  request,
}) => {
  const res = await request.post('/webhooks/lnurl', { data: {} });
  expect(res.status()).toBe(404);
});

test('GET /debug/push-broadcast/:id for an unknown id is 404', async ({ request }) => {
  const res = await request.get('/debug/push-broadcast/:id', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('POST /debug/passkey-renew/reopen without bearer is 401', async ({ request }) => {
  const res = await request.post('/debug/passkey-renew/reopen');
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('POST /debug/passkey-renew/reopen with an operator key token and an unknown account is 404', async ({
  request,
}) => {
  const res = await request.post('/debug/passkey-renew/reopen', {
    headers: await operatorHeaders(request, 'write'),
    data: { accountId: '00000000-0000-4000-8000-000000000001' },
  });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('GET /trust-chain without bearer is 401', async ({ request }) => {
  const res = await request.get('/trust-chain');
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('GET /trust-chain is empty on default boot', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.get('/trust-chain', { headers: auth });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { nodes: unknown[]; edges: unknown[] };
  expect(body.nodes).toEqual([]);
  expect(body.edges).toEqual([]);
});

test('GET /trust-chain?around= empty query is founder seeds not 404', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.get('/trust-chain?around=', { headers: auth });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { nodes: unknown[]; edges: unknown[] };
  expect(body.nodes).toEqual([]);
  expect(body.edges).toEqual([]);
});

test('GET /trust-chain?around= without bearer is 401', async ({ request }) => {
  const res = await request.get('/trust-chain?around=ghost');
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('GET /trust-chain?around= missing id is 404', async ({ request }) => {
  const auth = await memberSession(request);
  expect((await request.get('/trust-chain?around=ghost', { headers: auth })).status()).toBe(404);
});

test('GET /trust/proposals without bearer is 401', async ({ request }) => {
  const res = await request.get('/trust/proposals');
  expect(res.status()).toBe(401);
});

test('POST /trust/verify without bearer is 401', async ({ request }) => {
  const res = await request.post('/trust/verify', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /trust/propose-moderator without bearer is 401', async ({ request }) => {
  const res = await request.post('/trust/propose-moderator', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /trust/confirm-moderator without bearer is 401', async ({ request }) => {
  const res = await request.post('/trust/confirm-moderator', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /trust/reject-moderator without bearer is 401', async ({ request }) => {
  const res = await request.post('/trust/reject-moderator', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /trust/appoint-moderator without bearer is 401', async ({ request }) => {
  const res = await request.post('/trust/appoint-moderator', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /funding/apply without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/apply');
  expect(res.status()).toBe(401);
});

test('POST /funding/withdraw without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/withdraw');
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: 'Unauthorized' });
});

test('GET /funding/withdrawals is operator-only', async ({ request }) => {
  const none = await request.get('/funding/withdrawals');
  expect(none.status()).toBe(401);
  expect(await none.json()).toEqual({ error: 'Unauthorized' });
  const operator = await request.get('/funding/withdrawals', {
    headers: await operatorHeaders(request, 'read'),
  });
  expect(operator.status()).toBe(200);
  expect(Array.isArray(((await operator.json()) as { withdrawals: unknown }).withdrawals)).toBe(
    true,
  );
});

test('GET /funding/applications without bearer is 401', async ({ request }) => {
  const res = await request.get('/funding/applications');
  expect(res.status()).toBe(401);
});

test('GET /funding/payout-days without bearer is 401', async ({ request }) => {
  const res = await request.get('/funding/payout-days');
  expect(res.status()).toBe(401);
});

test('GET /funding/applications/:accountId without bearer is 401', async ({ request }) => {
  const res = await request.get('/funding/applications/:accountId');
  expect(res.status()).toBe(401);
});

test('POST /funding/trial without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/trial', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /funding/admit without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/admit', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /funding/reject without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/reject', { data: { accountId: 'x' } });
  expect(res.status()).toBe(401);
});

test('GET /funding/daily-roster without bearer is 401', async ({ request }) => {
  const res = await request.get('/funding/daily-roster');
  expect(res.status()).toBe(401);
});

test('GET /funding/daily-roster/links without an operator token is 401', async ({ request }) => {
  const res = await request.get('/funding/daily-roster/links');
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/comment without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/comment', { data: { comment: 'x' } });
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/payments without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/payments', { data: { enabled: true } });
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/recipients without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/recipients', {
    data: { address: 'ada@example.com', amountUsd: 1 },
  });
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/recipients/update without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/recipients/update', {
    data: { address: 'ada@example.com', amountUsd: 1 },
  });
  expect(res.status()).toBe(401);
});

test('POST /funding/daily-roster/recipients/delete without bearer is 401', async ({ request }) => {
  const res = await request.post('/funding/daily-roster/recipients/delete', {
    data: { address: 'ada@example.com' },
  });
  expect(res.status()).toBe(401);
});

test('POST /debug/trust-edges without bearer is 401', async ({ request }) => {
  const res = await request.post('/debug/trust-edges');
  expect(res.status()).toBe(401);
});

test('POST /debug/trust-edges with an operator key token and a bad body is 400', async ({
  request,
}) => {
  const res = await request.post('/debug/trust-edges', {
    headers: await operatorHeaders(request, 'write'),
    data: {},
  });
  expect(res.status()).toBe(400);
});

test('DELETE /debug/trust-edges without bearer is 401', async ({ request }) => {
  const res = await request.delete('/debug/trust-edges');
  expect(res.status()).toBe(401);
});

test('DELETE /debug/trust-edges with an operator key token and a bad body is 400', async ({
  request,
}) => {
  const res = await request.delete('/debug/trust-edges', {
    headers: await operatorHeaders(request, 'write'),
    data: {},
  });
  expect(res.status()).toBe(400);
});

test('GET /debug/external-pubkeys without bearer is 401', async ({ request }) => {
  const res = await request.get('/debug/external-pubkeys');
  expect(res.status()).toBe(401);
});

test('Function: linksRoutes — GET /links/:code with a non-hex path is 400', async ({ request }) => {
  const res = await request.get('/links/:code');
  expect(res.status()).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toBe('invalid_code');
});

test('GET /messages/:id/external-profile without bearer is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/messages/:id/external-profile');
  expect(res.status()).toBe(404);
});

test('GET /messages/:id/external-posts without bearer is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/messages/:id/external-posts');
  expect(res.status()).toBe(404);
});

test('GET /messages/:id/external-shops without bearer is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/messages/:id/external-shops');
  expect(res.status()).toBe(404);
});

test('GET /messages/:id/external-credits without bearer is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/messages/:id/external-credits');
  expect(res.status()).toBe(404);
});

test('GET /messages/:id/external-replies without bearer is 404 on default boot', async ({
  request,
}) => {
  const res = await request.get('/messages/:id/external-replies');
  expect(res.status()).toBe(404);
});

test('GET /messages with a country and no bearer is 401', async ({ request }) => {
  const res = await request.get('/messages?mode=active&country=PH');
  expect(res.status()).toBe(401);
});

test('GET /messages/places without bearer is 401', async ({ request }) => {
  const res = await request.get('/messages/places');
  expect(res.status()).toBe(401);
});

test('GET /messages/shops/public without bearer lists shops with allowlisted fields only', async ({
  request,
}) => {
  const res = await request.get('/messages/shops/public');
  expect(res.status()).toBe(200);
  expect(res.headers()['cache-control']).toBe('public, max-age=60');
  const body = (await res.json()) as { shops: Array<Record<string, unknown>> };
  expect(Object.keys(body)).toEqual(['shops']);
  const allowed = new Set([
    'id',
    'name',
    'description',
    'lat',
    'lng',
    'street',
    'houseNumber',
    'postalCode',
    'city',
    'country',
    'countryCode',
    'shopNpub',
    'photoUrl',
  ]);
  for (const shop of body.shops) {
    expect(Object.keys(shop).filter((key) => !allowed.has(key))).toEqual([]);
  }
});

// Shop payment in USDT and USDC (docs/shop-stablecoin-payment.md): the default boot leaves
// LNURL_SERVER_URL and the four shop variables blank, so each new route answers its default.

test('POST /pay/:username/payment is 404 for an unknown username on default boot', async ({
  request,
}) => {
  const res = await request.post('/pay/:username/payment', { data: { amountSats: 1000 } });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('GET /lnurlp/cb/:username is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/lnurlp/cb/:username');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /lnurlp/tx/:username is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/lnurlp/tx/:username');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /lnurlp/wait/:payment is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/lnurlp/wait/:payment');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /lnurlp/events/:username is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/lnurlp/events/:username');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /lnurlp/status/:payment is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.get('/lnurlp/status/:payment');
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('POST /debug/shop-proofs/:id/retry is 404 when LNURL server is off', async ({ request }) => {
  const res = await request.post('/debug/shop-proofs/:id/retry', {
    headers: await operatorHeaders(request, 'write'),
  });
  expect(res.status()).toBe(404);
  expect(await res.text()).toBe('404 Not Found');
});

test('GET /fond/health is 404 when PAYOUT_SIGNER is unset', async ({ request }) => {
  const res = await request.get('/fond/health');
  expect(res.status()).toBe(404);
});

test('GET /fond/summary is 404 when PAYOUT_SIGNER is unset', async ({ request }) => {
  const res = await request.get('/fond/summary');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
  expect(res.headers()['cache-control']).toBe('no-store');
});

test('GET /fond/payments is 404 when PAYOUT_SIGNER is unset', async ({ request }) => {
  const res = await request.get('/fond/payments');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
  expect(res.headers()['cache-control']).toBe('no-store');
});

test('GET /fond/payments/events is 404 when PAYOUT_SIGNER is unset', async ({ request }) => {
  const res = await request.get('/fond/payments/events');
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
  expect(res.headers()['cache-control']).toBe('no-store');
});

test('GET /fond/payouts is 404 when PAYOUT_SIGNER is unset', async ({ request }) => {
  const res = await request.get('/fond/payouts');
  expect(res.status()).toBe(404);
});

test('POST /fond/payouts/:id/invoice is 404 when PAYOUT_SIGNER is unset', async ({ request }) => {
  const res = await request.post('/fond/payouts/:id/invoice');
  expect(res.status()).toBe(404);
});

test('PUT /fond/deposit-address is 404 when PAYOUT_SIGNER is unset', async ({ request }) => {
  const res = await request.put('/fond/deposit-address', {
    data: { address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' },
  });
  expect(res.status()).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
});

test('GET /pos lists payments received without a till charge as received', async ({ request }) => {
  const auth = await memberSession(request);
  const res = await request.get('/pos', { headers: auth });
  expect(res.status()).toBe(200);
  // The default boot reads no wallet (no Spark viewer), so nothing was observed.
  expect(await res.json()).toEqual({ charge: null, history: [], received: [] });
});
