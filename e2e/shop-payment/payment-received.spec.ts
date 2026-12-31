/**
 * The LNURL server's payment webhook (`POST /webhooks/lnurl`) against the shop
 * api, which sets `LNURL_WEBHOOK_SECRET` and has members with a verified
 * wallet. Push subscriptions need VAPID, which this boot leaves blank, so a
 * known receiver ends at `no_device`.
 */

import { expect, test } from '@playwright/test';
import { paymentNotice as paymentBody, postWebhook, verifiedShop } from './fixtures';

test('Function: resolvePaymentWebhookSecret — the shop api mounts POST /webhooks/lnurl', async ({
  request,
}) => {
  const res = await postWebhook(request, paymentBody(`02${'1'.repeat(64)}`), null);
  expect(res.status()).toBe(401);
});

test('Function: webhookRoutes — an unsigned or wrongly signed webhook is 401', async ({
  request,
}) => {
  const body = paymentBody(`02${'1'.repeat(64)}`);
  expect((await postWebhook(request, body, null)).status()).toBe(401);
  const wrong = await postWebhook(request, body, 'not-the-secret');
  expect(wrong.status()).toBe(401);
  expect(await wrong.json()).toEqual({ error: 'Unauthorized' });
});

test('Function: breezSignatureValid — a body signed with the secret is accepted', async ({
  request,
}) => {
  const res = await postWebhook(request, paymentBody(`02${'1'.repeat(64)}`));
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ outcome: 'unknown' });
});

test('Function: parsePaymentReceived — a signed body of another template is ignored', async ({
  request,
}) => {
  const res = await postWebhook(request, JSON.stringify({ template: 'other', data: {} }));
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ outcome: 'ignored' });
});

test('Function: notifyPaymentReceived — a verified wallet without a push device queues nothing', async ({
  request,
}) => {
  const shop = await verifiedShop(request, 'paid');
  const res = await postWebhook(request, paymentBody(shop.sparkPubkey));
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ outcome: 'no_device' });
});

test('Function: accountHasLiveSubscription — a verified wallet without a live push subscription is no_device', async ({
  request,
}) => {
  const shop = await verifiedShop(request, 'paidlive');
  const res = await postWebhook(request, paymentBody(shop.sparkPubkey));
  expect(await res.json()).toEqual({ outcome: 'no_device' });
});

test('Function: buildPaymentReceivedPushPayload — no payload without a push subscription (VAPID blank)', async ({
  request,
}) => {
  const shop = await verifiedShop(request, 'paidpush');
  const subscribe = await request.post('/me/push-subscriptions', {
    headers: { authorization: `Bearer ${shop.token}` },
    data: { endpoint: 'https://push.example/e2e', keys: { p256dh: 'p', auth: 'a' } },
  });
  expect(subscribe.status()).toBe(503);
  expect(await subscribe.json()).toEqual({ error: 'Push is not configured' });
  const res = await postWebhook(request, paymentBody(shop.sparkPubkey));
  expect(await res.json()).toEqual({ outcome: 'no_device' });
});
