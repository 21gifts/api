import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { InMemoryAuthStore } from '@/lib/auth/store';
import { unsignedNostrDefaults } from '@/lib/message';
import { InMemoryMessageStore, type MessageInvoiceAttempt } from '@/lib/message-store';
import { ensureAccountNostrKey } from '@/lib/nostr/keys';
import { parseNostrKek } from '@/lib/nostr/kek';
import { InvoiceRateLimiter, PostRateLimiter } from '@/lib/nostr/rate-limit';
import { messagesRoutes } from '@/routes/messages';
import { REPAYMENT_BILLS_MAX, myLoansRoutes } from '@/routes/repayment';
import type { GoalFiatCode } from '@/lib/goal-rate';
import type { FxSpotQuote } from '@/lib/fx-spot';
import { InMemoryFxSpotStore } from '@/lib/fx-spot-store';
import { InMemoryGiftStore } from '@/lib/gift-store';
import { InMemorySparkInvoiceStore } from '@/lib/spark-invoice-store';
import { resolveZapRelays } from '@/lib/nostr/relays';
import {
  formatCents,
  repaymentDescription,
  repaymentPartDescription,
} from '@/lib/credit-repayment';
import { bolt11ExpiresAtMs } from '@/lib/bolt11';
import type { FetchFn } from '@/lib/lnurlp';
import { RecordingPublisher } from '@/lib/nostr/publish';
import { RecordingQuerier } from '@/lib/nostr/query';
import { ingestZapReceipt, settleInvoiceManually } from '@/lib/nostr/zap-index';
import { concatBytes, decodeProto, protoBytesField, protoVarintField } from '@/lib/protobuf';
import { InMemorySparkTransferClaims } from '@/lib/spark-transfer-claim';
import { runSparkInvoiceTick } from '@/lib/spark-worker';
import { createApp } from '@/server';
import { PINNED, replacePinnedWallet } from '@/__tests__/helpers/recovery';
import {
  BOLT11,
  LNURL_SERVER,
  WALLET_PUBKEY,
  allInternal,
  createWalletAccount,
  walletLnurlFetch,
  type SeenRequest,
} from '@/__tests__/helpers/wallet-lnurl';

/**
 * Day 1 of the default credit below: it fills 2026-11-17, so its plan would
 * start 2026-11-18; that is before the earliest start, so day 0 is 2026-11-28.
 */
const now = (): number => Date.UTC(2026, 10, 29, 12);
const CREDIT = '55555555-5555-4555-8555-555555555555';
const GIVER = '11111111-1111-4111-8111-111111111111';

function spot(rates: FxSpotQuote['rates']): FxSpotQuote {
  return { asOf: '2026-11-13T12:00:00.000Z', source: 'test', rates };
}

async function readyCredit(options?: {
  rules?: boolean;
  eventId?: string | null;
  /** `false` leaves the default giver without a verified wallet. */
  giverWallet?: boolean;
  giverKey?: boolean;
  kek?: boolean;
  fundedAt?: Date | null;
  termDays?: number | null;
  goalCurrency?: 'USD';
  goalAmount?: string | null;
  rate?: boolean;
  /** When set with `rate`, each quote reads `current` so a test can move the price. */
  rateUsd?: { current: string };
  authorId?: string;
  giverAccount?: boolean;
  giverName?: string | null;
  giverUsername?: string | null;
  fetch?: boolean;
  pr?: string;
  /** Giver from `createWalletAccount`, answered by `walletLnurlFetch`, with the Spark store mounted. */
  walletGiver?: boolean;
  /** Test-only repayment limiter override. */
  repaymentLimiter?: InvoiceRateLimiter;
  /** Credit message id; defaults to `CREDIT`. */
  messageId?: string;
}): Promise<{
  app: Hono;
  messages: InMemoryMessageStore;
  auth: InMemoryAuthStore;
  seen: SeenRequest[];
}> {
  const creditId = options?.messageId ?? CREDIT;
  const kek = parseNostrKek('11'.repeat(32));
  const authorId = options?.authorId ?? 'acc';
  const auth = new InMemoryAuthStore();
  await auth.createAccount({
    id: authorId,
    linkingKey: `02${'ab'.repeat(32)}`,
    role: 'verified',
    name: 'Ada',
    forumLawsDismissed: false,
    location: null,
    viewKey: 'a'.repeat(64),
    createdAt: 1,
    rulesAgreedAt: options?.rules === false ? null : now(),
    username: 'ada',
  });
  if (options?.walletGiver === true) {
    await createWalletAccount(auth, GIVER, 'bea');
  } else if (options?.giverAccount !== false) {
    await auth.createAccount({
      id: GIVER,
      linkingKey: `02${'cd'.repeat(32)}`,
      role: 'verified',
      name: options?.giverName === undefined ? 'Bea' : options.giverName,
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1,
      rulesAgreedAt: now(),
      username: options?.giverUsername === undefined ? 'bea' : options.giverUsername,
    });
    const giverUsername = options?.giverUsername === undefined ? 'bea' : options.giverUsername;
    if (options?.giverWallet !== false && giverUsername !== null) {
      await auth.claimSparkPubkey(GIVER, WALLET_PUBKEY);
      await auth.markSparkPubkeyVerified(GIVER, WALLET_PUBKEY, giverUsername, 2);
    }
  }
  await auth.createSession({ token: authorId, accountId: authorId, createdAt: now() });
  await ensureAccountNostrKey(auth, authorId, kek);
  if (options?.giverAccount !== false && options?.giverKey !== false) {
    await ensureAccountNostrKey(auth, GIVER, kek);
  }
  const messages = new InMemoryMessageStore();
  await messages.create({
    id: creditId,
    accountId: authorId,
    name: 'Ada',
    text: 'need a ticket',
    createdAt: new Date(now()),
    hasPhoto: false,
    ...unsignedNostrDefaults(),
    eventId: options?.eventId === undefined ? 'ee'.repeat(32) : options.eventId,
    sats: 21,
    goalSats: options?.fundedAt === null ? 1000 : 21,
    goalRepayable: true,
    goalTermDays: options?.termDays === undefined ? 1 : options.termDays,
    goalFundedAt:
      options?.fundedAt === undefined ? new Date(Date.UTC(2026, 10, 17, 12)) : options.fundedAt,
    ...(options?.goalCurrency === undefined
      ? {}
      : {
          goalCurrency: options.goalCurrency,
          goalAmount: options.goalAmount === undefined ? '0.21' : options.goalAmount,
        }),
  });
  await messages.recordZapReceipt(
    'r1',
    creditId,
    21,
    options?.goalCurrency === 'USD' ? { usd: '0.21', chf: null, eur: null, php: null } : null,
  );
  await messages.updateZapReceiptGift('r1', { payerAccountId: GIVER });
  const lnurlFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.includes('/.well-known/lnurlp/')) {
      return new Response(
        JSON.stringify({
          callback: `${LNURL_SERVER.publicBaseUrl}/lnurlp/bea/invoice`,
          minSendable: 1000,
          maxSendable: 10_000_000_000,
          allowsNostr: true,
          nostrPubkey: 'aa'.repeat(32),
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ pr: options?.pr ?? 'lnbc21n1repay' }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  const wallet = walletLnurlFetch('bea');
  const fetchImpl = options?.walletGiver === true ? wallet.fetchImpl : lnurlFetch;
  const app = new Hono().route(
    '/messages',
    messagesRoutes({
      store: messages,
      authStore: auth,
      now,
      ...(options?.kek === false ? {} : { nostrKek: kek }),
      ...(options?.rate
        ? {
            fxSpot: {
              latest: async () => spot({ USD: options.rateUsd?.current ?? '100000.00' }),
            },
          }
        : {}),
      ...(options?.fetch === false ? {} : { fetchImpl }),
      lnurlServer: LNURL_SERVER,
      ...(options?.walletGiver === true ? { sparkInvoices: new InMemorySparkInvoiceStore() } : {}),
      postLimiter: new PostRateLimiter(),
      invoiceLimiter: new InvoiceRateLimiter(),
      repaymentLimiter: options?.repaymentLimiter ?? new InvoiceRateLimiter(),
    }),
  );
  return { app, messages, auth, seen: wallet.seen };
}

describe('credit repayment', () => {
  it('lists the public ledger without a session', async () => {
    const { app, messages } = await readyCredit();
    await messages.recordZapReceipt('r-anon', CREDIT, 5, null);
    const res = await app.request(`/messages/${CREDIT}/repayment`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      currency: string;
      startsOn: string | null;
      unassignedSats: number;
      givers: { name: string; givenSats: number }[];
      repayments: { dueOn: string; sats: number; status: string; via: string }[];
    };
    expect(body.currency).toBe('BTC');
    expect(body.startsOn).toBe('2026-11-28');
    expect(body.unassignedSats).toBe(5);
    expect(body.givers).toEqual([
      {
        accountId: GIVER,
        name: 'Bea',
        username: 'bea',
        givenSats: 21,
        givenAmount: null,
        canReceive: true,
      },
    ]);
    expect(body.repayments[0]).toMatchObject({
      dueOn: '2026-11-28',
      sats: 21,
      status: 'due',
      via: 'lightning',
      amount: null,
      name: 'Bea',
      dueSats: 21,
    });
    const post = await app.request(`/messages/${CREDIT}/repayment`, { method: 'POST' });
    expect(post.status).toBe(401);
    const badPost = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer nope' },
    });
    expect(badPost.status).toBe(401);
    const badId = await app.request('/messages/not-a-uuid/repayment', {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });
    expect(badId.status).toBe(404);
  });

  it('starts a credit filled 2026-10-09 on 2026-11-28, the earliest start', async () => {
    const { app } = await readyCredit({ fundedAt: new Date(Date.UTC(2026, 9, 9, 6)) });
    const res = await app.request(`/messages/${CREDIT}/repayment`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      startsOn: string | null;
      repayments: { dueOn: string | null }[];
    };
    expect(body.startsOn).toBe('2026-11-28');
    expect(body.repayments[0]?.dueOn).toBe('2026-11-28');
  });

  it('starts a credit filled 2026-11-09 on 2026-11-28, the earliest start', async () => {
    const { app } = await readyCredit({
      fundedAt: new Date(Date.UTC(2026, 10, 9, 14, 12, 13, 130)),
    });
    const res = await app.request(`/messages/${CREDIT}/repayment`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      startsOn: string | null;
      repayments: { dueOn: string | null }[];
    };
    expect(body.startsOn).toBe('2026-11-28');
    expect(body.repayments[0]?.dueOn).toBe('2026-11-28');
  });

  it('shows the due share and invoices the giver wallet address', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const lnurlPay = await import('@/lib/lnurl-pay');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    const requestSpy = vi.spyOn(lnurlPay, 'requestZapInvoice');
    try {
      const { app, messages } = await readyCredit();
      const status = await app.request(`/messages/${CREDIT}/repayment`, {
        headers: { authorization: 'Bearer acc' },
      });
      expect(status.status).toBe(200);
      const body = (await status.json()) as { daysDue: number; next: { sats: number } };
      expect(body.daysDue).toBeGreaterThan(0);
      expect(body.next.sats).toBe(21);
      const pay = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(pay.status).toBe(200);
      expect(await pay.json()).toEqual({ pr: 'lnbc21n1repay', amountSats: 21, sparkInvoice: null });
      const attempt = (await messages.listInvoiceAttempts(5))[0];
      expect(attempt?.lightningAddress).toBe('bea@example.test');
      expect(attempt?.description).toBe(`repay:0:${GIVER}`);
      const zapRequestJson = requestSpy.mock.calls[0]?.[0]?.zapRequestJson;
      expect(typeof zapRequestJson).toBe('string');
      const relays = (JSON.parse(zapRequestJson ?? '') as { tags: string[][] }).tags
        .find((tag) => tag[0] === 'relays')
        ?.slice(1);
      expect(relays?.length).toBeGreaterThan(0);
      const read = resolveZapRelays(process.env);
      expect(relays?.every((url) => read.includes(url))).toBe(true);
      expect(nip57.mock.calls[0]?.[1]).toBe(zapRequestJson);
      expect(Object.keys(JSON.parse(zapRequestJson ?? ''))).toEqual([
        'id',
        'pubkey',
        'created_at',
        'kind',
        'tags',
        'content',
        'sig',
      ]);
      const again = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({
        pr: 'lnbc21n1repay',
        amountSats: 21,
        sparkInvoice: null,
      });
      const emptyBody = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc', 'content-type': 'application/json' },
        body: '',
      });
      expect(emptyBody.status).toBe(200);
      expect(await emptyBody.json()).toEqual({
        pr: 'lnbc21n1repay',
        amountSats: 21,
        sparkInvoice: null,
      });
      const emptyObject = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc', 'content-type': 'application/json' },
        body: '{}',
      });
      expect(emptyObject.status).toBe(200);
      expect(await emptyObject.json()).toEqual({
        pr: 'lnbc21n1repay',
        amountSats: 21,
        sparkInvoice: null,
      });
      expect(await messages.listInvoiceAttempts(5)).toHaveLength(1);
    } finally {
      nip57.mockRestore();
      requestSpy.mockRestore();
    }
  });

  it('returns the open repayment invoice when the fiat price moves', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    const rate = { current: '100000.00' };
    try {
      const { app, messages } = await readyCredit({
        authorId: 'acc-reprice',
        goalCurrency: 'USD',
        goalAmount: '0.01',
        rate: true,
        rateUsd: rate,
      });
      await messages.recordZapIngest({
        id: '11111111-1111-4111-8111-111111111113',
        createdAt: new Date(now()),
        receiptId: 'r1',
        noteEventId: null,
        messageId: CREDIT,
        outcome: 'indexed',
        reason: null,
        amountSats: 21,
        amountUsd: '0.01',
        amountChf: '0.01',
        amountEur: '0.01',
        amountPhp: '0.01',
        receiptPubkey: null,
        receipt: {},
      });
      const first = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-reprice' },
      });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({
        pr: 'lnbc21n1repay',
        amountSats: 10,
        sparkInvoice: null,
      });
      rate.current = '50000.00';
      const second = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-reprice' },
      });
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({
        pr: 'lnbc21n1repay',
        amountSats: 10,
        sparkInvoice: null,
      });
      expect(await messages.listInvoiceAttempts(5)).toHaveLength(1);
    } finally {
      nip57.mockRestore();
    }
  });

  it('mints again when the outstanding repayment invoice has expired', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    const inspected = vi.spyOn(bolt11, 'inspectBolt11').mockReturnValue({
      paymentHash: 'ab'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: null,
      expirySeconds: 0,
    });
    // `invoiceStillOpen` lives next to `inspectBolt11`, so the spy above does
    // not reach its internal call; expire the stored invoice through it.
    const stillOpen = vi.spyOn(bolt11, 'invoiceStillOpen').mockReturnValue(false);
    try {
      const { app } = await readyCredit({ authorId: 'acc-expire' });
      const first = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-expire' },
      });
      expect(first.status).toBe(200);
      const second = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-expire' },
      });
      expect(second.status).toBe(429);
    } finally {
      nip57.mockRestore();
      inspected.mockRestore();
      stillOpen.mockRestore();
    }
  });

  it('returns 429 when the injected repayment limiter denies', async () => {
    const repaymentLimiter = new InvoiceRateLimiter();
    vi.spyOn(repaymentLimiter, 'allow').mockReturnValue(false);
    const { app } = await readyCredit({ authorId: 'acc-lim', repaymentLimiter });
    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-lim' },
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many payments' });
    expect(res.headers.get('Retry-After')).toBe('10');
  });

  it('refuses an author who has not agreed to the rules', async () => {
    const { app } = await readyCredit({ rules: false, authorId: 'acc-rules' });
    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-rules' },
    });
    expect(res.status).toBe(409);
  });

  it('says nothing is due on the funding day', async () => {
    const { app } = await readyCredit({
      authorId: 'acc-today',
      fundedAt: new Date(now()),
    });
    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-today' },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Nothing is due' });
    const status = await app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-today' },
    });
    expect(status.status).toBe(200);
    expect((await status.json()) as { next: null }).toMatchObject({ next: null });
  });

  it('refuses a note that is not signed yet', async () => {
    const { app } = await readyCredit({ authorId: 'acc-unsigned', eventId: null });
    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-unsigned' },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This message cannot be paid yet' });
    const blank = await readyCredit({ authorId: 'acc-blank-event', eventId: '' });
    const empty = await blank.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-blank-event' },
    });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: 'This message cannot be paid yet' });
  });

  it('refuses a giver without a verified wallet or key', async () => {
    const missingAddress = await readyCredit({
      authorId: 'acc-noaddr',
      giverWallet: false,
    });
    const noAddress = await missingAddress.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-noaddr' },
    });
    expect(noAddress.status).toBe(400);
    expect(await noAddress.json()).toEqual({
      error: 'A giver has no Lightning address',
      code: 'cannot_receive',
    });
    const missingKey = await readyCredit({ authorId: 'acc-nokey', giverKey: false });
    const noKey = await missingKey.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-nokey' },
    });
    expect(noKey.status).toBe(400);
    expect(await noKey.json()).toEqual({ error: 'A giver has no Lightning address' });
  });

  it('is unavailable without a signing key', async () => {
    const { app } = await readyCredit({ authorId: 'acc-kek', kek: false });
    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-kek' },
    });
    expect(res.status).toBe(503);
    const sign = await import('@/lib/nostr/sign');
    const broken = vi.spyOn(sign, 'signEventForAccount').mockRejectedValue(new Error('sign'));
    const signed = await readyCredit({ authorId: 'acc-sign' });
    const signRes = await signed.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-sign' },
    });
    broken.mockRestore();
    expect(signRes.status).toBe(503);
  });

  it('reports a wallet that cannot take a zap', async () => {
    const { app } = await readyCredit({ authorId: 'acc-nozap' });
    const original = globalThis.fetch;
    const routes = await import('@/lib/lnurl-pay');
    const spy = vi.spyOn(routes, 'requestZapInvoice').mockResolvedValue({
      ok: false,
      reason: 'noZap',
      lnurlResponse: null,
    });
    void original;
    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-nozap' },
    });
    spy.mockRestore();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "The recipient's wallet cannot receive this Bitcoin payment",
      code: 'cannot_receive',
    });
  });

  it('reports an unreachable wallet and a non-zap invoice', async () => {
    const unreachable = await readyCredit({ authorId: 'acc-down' });
    const down = vi.spyOn(await import('@/lib/lnurl-pay'), 'requestZapInvoice').mockResolvedValue({
      ok: false,
      reason: 'unreachable',
      lnurlResponse: null,
    });
    const downRes = await unreachable.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-down' },
    });
    down.mockRestore();
    expect(downRes.status).toBe(400);
    expect(await downRes.json()).toEqual({ error: 'Could not start the Bitcoin payment' });
    const plain = await readyCredit({ authorId: 'acc-plain' });
    const plainRes = await plain.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-plain' },
    });
    expect(plainRes.status).toBe(400);
    expect(await plainRes.json()).toEqual({
      error: "The recipient's wallet cannot receive this Bitcoin payment",
      code: 'cannot_receive',
    });
  });

  it('does not hand out an invoice when recording the attempt throws', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app, messages } = await readyCredit({ authorId: 'acc-disk' });
      messages.recordInvoiceAttempt = () => Promise.reject(new Error('disk'));
      const res = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-disk' },
      });
      expect(res.status).toBe(503);
    } finally {
      nip57.mockRestore();
    }
  });

  it('counts a paid day and ignores an unknown note', async () => {
    const { app, messages } = await readyCredit({ authorId: 'acc-paid' });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 1,
      recipientAccountId: GIVER,
      dueSats: 21,
      paidAt: new Date(now()),
    });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: '77777777-7777-4777-8777-777777777777',
      dueSats: 21,
      paidAt: new Date(now()),
    });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      dueSats: 21,
      paidAt: new Date(now()),
    });
    const status = await app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-paid' },
    });
    expect(status.status).toBe(200);
    expect((await status.json()) as { next: null }).toMatchObject({ next: null, daysPaid: 1 });
    const missing = await app.request('/messages/22222222-2222-4222-8222-222222222222/repayment', {
      headers: { authorization: 'Bearer acc-paid' },
    });
    expect(missing.status).toBe(404);
    await messages.create({
      id: '33333333-3333-4333-8333-333333333333',
      accountId: 'acc-paid',
      name: 'Ada',
      text: 'plain',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const plain = await app.request('/messages/33333333-3333-4333-8333-333333333333/repayment');
    expect(plain.status).toBe(404);
    const badToken = await app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer nope' },
    });
    expect(badToken.status).toBe(200);
    await messages.markDeleted(CREDIT, new Date(now()), 'acc-paid');
    const hidden = await app.request(`/messages/${CREDIT}/repayment`);
    expect(hidden.status).toBe(404);
  });

  it('looks past a paid first day when the term has a later day', async () => {
    const { app, messages } = await readyCredit({ authorId: 'acc-twoday', termDays: 2 });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      dueSats: 10,
      paidAt: new Date(now()),
    });
    const status = await app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-twoday' },
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      daysPaid: 1,
      next: { dayIndex: 1, recipientAccountId: GIVER, sats: 11 },
    });
  });

  it('prices a fiat day and rejects a bad id', async () => {
    const { app } = await readyCredit({
      authorId: 'acc-fiat',
      goalCurrency: 'USD',
      goalAmount: '0.21',
      rate: true,
    });
    const status = await app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-fiat' },
    });
    expect(status.status).toBe(200);
    const missing = await app.request('/messages/not-a-uuid/repayment', {
      headers: { authorization: 'Bearer acc-fiat' },
    });
    expect(missing.status).toBe(404);
    const unavailable = await readyCredit({
      authorId: 'acc-norate',
      goalCurrency: 'USD',
      goalAmount: '0.21',
    });
    const blocked = await unavailable.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-norate' },
    });
    expect(blocked.status).toBe(503);
    const looked = await unavailable.app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-norate' },
    });
    expect(looked.status).toBe(503);
    const blank = await readyCredit({
      authorId: 'acc-blank',
      goalCurrency: 'USD',
      goalAmount: null,
      rate: true,
    });
    const blankRes = await blank.app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-blank' },
    });
    expect(blankRes.status).toBe(503);
    const blankPost = await blank.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-blank' },
    });
    expect(blankPost.status).toBe(503);
  });

  it('refuses a missing giver, rejects an undecodable invoice, and returns a payable one', async () => {
    const ghost = await readyCredit({ authorId: 'acc-ghost', giverAccount: false });
    const listed = await ghost.app.request(`/messages/${CREDIT}/repayment`);
    expect(listed.status).toBe(200);
    expect((await listed.json()) as { givers: { name: string }[] }).toMatchObject({
      givers: [{ name: '', username: null }],
    });
    const missingGiver = await ghost.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-ghost' },
    });
    expect(missingGiver.status).toBe(400);
    const unnamed = await readyCredit({
      authorId: 'acc-noname',
      giverName: null,
      giverUsername: null,
    });
    const blankName = await unnamed.app.request(`/messages/${CREDIT}/repayment`);
    expect((await blankName.json()) as { givers: { name: string }[] }).toMatchObject({
      givers: [{ name: '', username: null }],
    });
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    const decoded = vi.spyOn(bolt11, 'inspectBolt11').mockReturnValue({
      paymentHash: 'ab'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: 'cd'.repeat(32),
      expirySeconds: null,
    });
    const offline = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    try {
      const native = await readyCredit({ authorId: 'acc-native', fetch: false });
      const nativeRes = await native.app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-native' },
      });
      expect(nativeRes.status).toBe(400);
      const blank = await readyCredit({ authorId: 'acc-blankpr' });
      const blankRes = await blank.app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-blankpr' },
      });
      expect(blankRes.status).toBe(200);
      expect(await blankRes.json()).toEqual({
        pr: 'lnbc21n1repay',
        amountSats: 21,
        sparkInvoice: null,
      });
    } finally {
      nip57.mockRestore();
      decoded.mockRestore();
      offline.mockRestore();
    }
  });

  it('shows an open credit and refuses payment until it is funded', async () => {
    const unfunded = await readyCredit({ authorId: 'acc-open', fundedAt: null });
    const open = await unfunded.app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-open' },
    });
    expect(open.status).toBe(200);
    expect((await open.json()) as { fundedAt: null; next: null }).toMatchObject({
      fundedAt: null,
      startsOn: null,
      next: null,
      repayments: [{ dueOn: null, status: 'scheduled', sats: 21, paidSats: 0, paidAmount: null }],
    });
    const pay = await unfunded.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-open' },
    });
    expect(pay.status).toBe(404);
    const closed = await readyCredit({ authorId: 'acc-closed' });
    const unknown = await closed.app.request(
      '/messages/22222222-2222-4222-8222-222222222222/repayment',
      { method: 'POST', headers: { authorization: 'Bearer acc-closed' } },
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Not found' });
    await closed.messages.create({
      id: '33333333-3333-4333-8333-333333333334',
      accountId: 'acc-closed',
      name: 'Ada',
      text: 'plain',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const plain = await closed.app.request(
      '/messages/33333333-3333-4333-8333-333333333334/repayment',
      { method: 'POST', headers: { authorization: 'Bearer acc-closed' } },
    );
    expect(plain.status).toBe(404);
    await closed.auth.createSession({ token: 'giver-closed', accountId: GIVER, createdAt: now() });
    const stranger = await closed.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer giver-closed' },
    });
    expect(stranger.status).toBe(404);
    await closed.messages.markDeleted(CREDIT, new Date(now()), 'acc-closed');
    const hidden = await closed.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-closed' },
    });
    expect(hidden.status).toBe(404);
    const noTermPost = await readyCredit({ authorId: 'acc-noterm-post', termDays: null });
    const missingTermPost = await noTermPost.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc-noterm-post' },
    });
    expect(missingTermPost.status).toBe(404);
    const noTerm = await readyCredit({ authorId: 'acc-noterm', termDays: null });
    const missingTerm = await noTerm.app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-noterm' },
    });
    expect(missingTerm.status).toBe(404);
  });

  it('repays the recorded cent, not a rounded-away share', async () => {
    const { app, messages } = await readyCredit({
      authorId: 'acc-cent',
      goalCurrency: 'USD',
      goalAmount: '0.01',
      rate: true,
    });
    await messages.recordZapIngest({
      id: '11111111-1111-4111-8111-111111111112',
      createdAt: new Date(now()),
      receiptId: 'r1',
      noteEventId: null,
      messageId: CREDIT,
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      amountUsd: '0.01',
      amountChf: '0.01',
      amountEur: '0.01',
      amountPhp: '0.01',
      receiptPubkey: null,
      receipt: {},
    });
    const payers = await messages.listCreditPayers(CREDIT);
    expect(payers[0]?.usd).toBe('0.01');
    const status = await app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-cent' },
    });
    expect(status.status).toBe(200);
    expect((await status.json()) as { next: { sats: number } }).toMatchObject({
      next: { sats: 10, recipientAccountId: GIVER },
      givers: [{ givenAmount: '0.01' }],
      repayments: [{ amount: '0.01', sats: null, status: 'due' }],
    });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      dueSats: 10,
      paidAt: new Date(now()),
    });
    const again = await app.request(`/messages/${CREDIT}/repayment`, {
      headers: { authorization: 'Bearer acc-cent' },
    });
    expect((await again.json()) as { repayments: { sats: number }[] }).toMatchObject({
      repayments: [{ amount: '0.01', sats: 10, paidSats: 10, status: 'paid' }],
      next: null,
    });
  });

  it('drops account-less sat weight from a fiat split when the snapshot is missing', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app, messages } = await readyCredit({
        authorId: 'acc-open-weight',
        goalCurrency: 'USD',
        goalAmount: '1.00',
        rate: true,
      });
      await messages.recordZapReceipt('r-anon-weight', CREDIT, 21, null);
      const status = await app.request(`/messages/${CREDIT}/repayment`, {
        headers: { authorization: 'Bearer acc-open-weight' },
      });
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({
        unassignedSats: 21,
        givers: [{ accountId: GIVER, givenAmount: '0.50' }],
        repayments: [{ amount: '0.50', accountId: GIVER }],
        next: { sats: 500, recipientAccountId: GIVER },
      });
      const pay = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc-open-weight' },
      });
      expect(pay.status).toBe(200);
      expect(await pay.json()).toEqual({
        pr: 'lnbc21n1repay',
        amountSats: 500,
        sparkInvoice: null,
      });
    } finally {
      nip57.mockRestore();
    }
  });
});

describe('credit repayment to a wallet-backed giver', () => {
  async function postRepay(app: Hono, payer: string): Promise<Response> {
    return app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${payer}` },
    });
  }

  function outstandingAttempt(overrides: Partial<MessageInvoiceAttempt>): MessageInvoiceAttempt {
    return {
      id: crypto.randomUUID(),
      createdAt: new Date(now()),
      messageId: CREDIT,
      payerAccountId: 'acc',
      authorAccountId: GIVER,
      amountSats: 21,
      lightningAddress: 'bea@example.test',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: BOLT11,
      paymentHash: null,
      description: `repay:0:${GIVER}`,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: null,
      conversationMessageId: null,
      fiatPinned: false,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      ...overrides,
    };
  }

  it('invoices the wallet internally and hands out the same Spark invoice again', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app, messages, seen } = await readyCredit({ walletGiver: true, authorId: 'wal-1' });
      const first = await postRepay(app, 'wal-1');
      expect(first.status).toBe(200);
      const body = (await first.json()) as { pr: string; amountSats: number; sparkInvoice: string };
      expect(body.pr).toBe(BOLT11);
      expect(body.amountSats).toBe(21);
      expect(body.sparkInvoice.startsWith('spark1')).toBe(true);
      expect(allInternal(seen)).toBe(true);
      const attempt = (await messages.listInvoiceAttempts(5))[0];
      expect(attempt?.lightningAddress).toBe('bea@example.test');
      const again = await postRepay(app, 'wal-1');
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(body);
      expect(await messages.listInvoiceAttempts(5)).toHaveLength(1);
    } finally {
      nip57.mockRestore();
    }
  });

  it('reuses an open invoice without a Spark invoice when its zap request is unusable', async () => {
    const { app, messages } = await readyCredit({ walletGiver: true, authorId: 'wal-3' });
    await messages.recordInvoiceAttempt(outstandingAttempt({ zapRequest: null }));
    const res = await postRepay(app, 'wal-3');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pr: BOLT11, amountSats: 21, sparkInvoice: null });
  });

  it('waits for an open invoice minted for another address, then mints for the wallet', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const earlier = await readyCredit({ pr: BOLT11, authorId: 'wal-4' });
      expect((await postRepay(earlier.app, 'wal-4')).status).toBe(200);
      const stored = (await earlier.messages.listInvoiceAttempts(5))[0];
      expect(stored?.lightningAddress).toBe('bea@example.test');
      const open = await readyCredit({ walletGiver: true, authorId: 'wal-5' });
      await open.messages.recordInvoiceAttempt(
        outstandingAttempt({
          lightningAddress: 'bea@example.com',
          zapRequest: stored?.zapRequest ?? null,
        }),
      );
      const refused = await postRepay(open.app, 'wal-5');
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'A payment for this share is still open' });
      expect(await open.messages.listInvoiceAttempts(5)).toHaveLength(1);

      const expired = await readyCredit({ walletGiver: true, authorId: 'wal-6' });
      await expired.messages.recordInvoiceAttempt(
        outstandingAttempt({
          lightningAddress: 'bea@example.com',
          zapRequest: stored?.zapRequest ?? null,
          createdAt: new Date(now() - 30 * 24 * 60 * 60 * 1000),
        }),
      );
      expect((await postRepay(expired.app, 'wal-6')).status).toBe(200);
      const attempts = await expired.messages.listInvoiceAttempts(5);
      expect(attempts.map((row) => row.lightningAddress).sort()).toEqual([
        'bea@example.com',
        'bea@example.test',
      ]);
    } finally {
      nip57.mockRestore();
    }
  });
});

describe('repayment from the in-app wallet', () => {
  const AUTHOR = 'loan-author';
  const WALLET_GIVER = '22222222-2222-4222-8222-222222222222';
  const NO_WALLET = '33333333-3333-4333-8333-333333333333';
  const SECOND_CREDIT = '66666666-6666-4666-8666-666666666666';
  const EARLY_CREDIT = '17171717-1717-4171-8171-171717171717';
  const FILLED_EARLY = new Date('2026-11-09T14:12:13.130Z');
  /**
   * Day 0 of a credit filled `FILLED_EARLY`: the day after it filled,
   * 2026-11-10, is before the earliest start, so 2026-11-28.
   */
  const DAY_ZERO = Date.UTC(2026, 10, 28, 12);
  /** The day before {@link DAY_ZERO}: 2026-11-27 12:00 UTC. */
  const BEFORE_DAY_ZERO = Date.UTC(2026, 10, 27, 12);
  /** Monday 2027-03-01 12:00 UTC: a credit funded 2027-02-27 has days 0 and 1 due. */
  const MONDAY = Date.UTC(2027, 2, 1, 12);
  const SUNDAY = Date.UTC(2027, 1, 28, 12);

  interface Giver {
    id: string;
    sats: number;
    /** A verified wallet: the giver can receive. */
    wallet: boolean;
    /** Stored identity key; defaults to a per-giver key. */
    sparkPubkey?: string;
    /** USD gift-time snapshot; `null` means this gift has no snapshot. */
    fiatAmount?: string | null;
  }

  /** Answers any wallet-backed username on the LNURL server with a zap-capable pay request. */
  function anyWalletFetch(options?: {
    pr?: string;
    allowsNostr?: boolean;
    refuseUsername?: string;
    refuseUsernameAfter?: number;
    seen?: string[];
  }): (input: string | URL | Request) => Promise<Response> {
    const lookups = new Map<string, number>();
    return async (input) => {
      const url = String(input);
      options?.seen?.push(url);
      const lud16 = /\/\.well-known\/lnurlp\/([^/?]+)$/.exec(url);
      if (lud16 !== null) {
        const username = lud16[1] ?? '';
        const lookup = (lookups.get(username) ?? 0) + 1;
        lookups.set(username, lookup);
        const refuses =
          options?.refuseUsername === username && lookup > (options.refuseUsernameAfter ?? 0);
        return Response.json({
          tag: 'payRequest',
          callback: `${LNURL_SERVER.publicBaseUrl}/lnurlp/${username}/invoice`,
          metadata: '[["text/plain","x"]]',
          minSendable: 1000,
          maxSendable: 1_000_000_000,
          allowsNostr: refuses ? false : (options?.allowsNostr ?? true),
          nostrPubkey: 'bb'.repeat(32),
        });
      }
      return Response.json({ pr: options?.pr ?? BOLT11 });
    };
  }

  // listCreditPayers reads the oldest indexed ingest, not the receipt delta.
  async function indexGiftSnapshot(
    messages: InMemoryMessageStore,
    receiptId: string,
    messageId: string,
    sats: number,
    fiat: { usd: string | null; chf: string | null; eur: string | null; php: string | null },
  ): Promise<void> {
    await messages.recordZapIngest({
      id: crypto.randomUUID(),
      createdAt: new Date(Date.UTC(2027, 1, 21)),
      receiptId,
      noteEventId: null,
      messageId,
      outcome: 'indexed',
      reason: null,
      amountSats: sats,
      amountUsd: fiat.usd,
      amountChf: fiat.chf,
      amountEur: fiat.eur,
      amountPhp: fiat.php,
      receiptPubkey: null,
      receipt: {},
    });
  }

  async function loanSetup(options?: {
    givers?: Giver[];
    /** Credit message id; defaults to `CREDIT`. */
    messageId?: string;
    now?: number;
    termDays?: number;
    fundedAt?: Date | null;
    goalCurrency?: GoalFiatCode;
    goalAmount?: string | null;
    rate?: boolean;
    /** Spot loader; overrides `rate`. */
    rates?: () => Promise<FxSpotQuote | null>;
    eventId?: string | null;
    rules?: boolean;
    limiter?: InvoiceRateLimiter;
    allowsNostr?: boolean;
    refuseUsername?: string;
    /** Let this many LNURL lookups for `refuseUsername` succeed first. */
    refuseUsernameAfter?: number;
    sparkInvoices?: boolean;
    /** Spark invoice store the test reads itself; overrides `sparkInvoices`. */
    sparkStore?: InMemorySparkInvoiceStore;
    sparkOperatorUrl?: string;
    /** Replaces the default LNURL server fake. */
    fetchImpl?: FetchFn;
  }): Promise<{
    app: Hono;
    messages: InMemoryMessageStore;
    auth: InMemoryAuthStore;
    clock: { now: number };
    fetched: string[];
  }> {
    const creditId = options?.messageId ?? CREDIT;
    const clock = { now: options?.now ?? MONDAY };
    const fetched: string[] = [];
    const now = (): number => clock.now;
    const kek = parseNostrKek('11'.repeat(32));
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: AUTHOR,
      linkingKey: `02${'ab'.repeat(32)}`,
      role: 'verified',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: 1,
      rulesAgreedAt: options?.rules === false ? null : 1,
      username: 'ada',
    });
    await auth.createSession({ token: AUTHOR, accountId: AUTHOR, createdAt: clock.now });
    await ensureAccountNostrKey(auth, AUTHOR, kek);
    const givers = options?.givers ?? [
      { id: WALLET_GIVER, sats: 300, wallet: true },
      { id: NO_WALLET, sats: 500, wallet: false },
    ];
    for (const [index, giver] of givers.entries()) {
      const username = `giver${index}`;
      await auth.createAccount({
        id: giver.id,
        linkingKey: null,
        role: 'verified',
        name: `Giver ${index}`,
        username,
        forumLawsDismissed: false,
        location: null,
        viewKey: index.toString(16).padStart(64, '0'),
        createdAt: 1,
        rulesAgreedAt: 1,
        walletRequired: true,
      });
      if (giver.wallet) {
        const key = giver.sparkPubkey ?? `02${String(index + 1).padStart(64, '0')}`;
        await auth.claimSparkPubkey(giver.id, key);
        expect(await auth.markSparkPubkeyVerified(giver.id, key, username, 2)).toBe(true);
      }
      await ensureAccountNostrKey(auth, giver.id, kek);
    }
    const messages = new InMemoryMessageStore();
    const total = givers.reduce((sum, giver) => sum + giver.sats, 0);
    await messages.create({
      id: creditId,
      accountId: AUTHOR,
      name: 'Ada',
      text: `${'x'.repeat(170)}`,
      createdAt: new Date(Date.UTC(2027, 1, 21)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: options?.eventId === undefined ? 'ee'.repeat(32) : options.eventId,
      sats: 0,
      goalSats: options?.fundedAt === null ? total * 2 : total,
      goalRepayable: true,
      goalTermDays: options?.termDays ?? 2,
      goalFundedAt:
        options?.fundedAt === undefined ? new Date(Date.UTC(2027, 1, 27, 12)) : options.fundedAt,
      ...(options?.goalCurrency === undefined
        ? {}
        : {
            goalCurrency: options.goalCurrency,
            // A collecting fiat loan asks twice the collected cents, like goalSats above.
            goalAmount:
              options.goalAmount === undefined
                ? options.fundedAt === null
                  ? '16.00'
                  : '8.00'
                : options.goalAmount,
          }),
    });
    for (const giver of givers) {
      const receiptId = `r-${giver.id}`;
      const delta =
        options?.goalCurrency !== undefined && giver.fiatAmount !== null
          ? {
              usd:
                options.goalCurrency === 'USD'
                  ? (giver.fiatAmount ?? formatCents(BigInt(giver.sats)))
                  : null,
              chf:
                options.goalCurrency === 'CHF'
                  ? (giver.fiatAmount ?? formatCents(BigInt(giver.sats)))
                  : null,
              eur:
                options.goalCurrency === 'EUR'
                  ? (giver.fiatAmount ?? formatCents(BigInt(giver.sats)))
                  : null,
              php:
                options.goalCurrency === 'PHP'
                  ? (giver.fiatAmount ?? formatCents(BigInt(giver.sats)))
                  : null,
            }
          : null;
      await messages.recordZapReceipt(receiptId, creditId, giver.sats, delta);
      await messages.updateZapReceiptGift(receiptId, { payerAccountId: giver.id });
      if (typeof giver.fiatAmount === 'string' && delta !== null) {
        await indexGiftSnapshot(messages, receiptId, creditId, giver.sats, delta);
      }
    }
    const latestSpot =
      options?.rates ??
      (options?.rate === true ? async () => spot({ USD: '100000.00' }) : async () => null);
    const sparkStore =
      options?.sparkStore ??
      (options?.sparkInvoices === true ? new InMemorySparkInvoiceStore() : undefined);
    const app = new Hono()
      .route(
        '/messages',
        messagesRoutes({
          store: messages,
          authStore: auth,
          now,
          nostrKek: kek,
          fxSpot: { latest: latestSpot },
          fetchImpl:
            options?.fetchImpl ??
            anyWalletFetch({
              seen: fetched,
              ...(options?.allowsNostr === undefined ? {} : { allowsNostr: options.allowsNostr }),
              ...(options?.refuseUsername === undefined
                ? {}
                : {
                    refuseUsername: options.refuseUsername,
                    refuseUsernameAfter: options.refuseUsernameAfter ?? 0,
                  }),
            }),
          lnurlServer: LNURL_SERVER,
          ...(sparkStore === undefined
            ? {}
            : { sparkInvoices: sparkStore, storedSparkInvoices: sparkStore }),
          ...(options?.sparkOperatorUrl === undefined
            ? {}
            : { sparkOperatorUrl: options.sparkOperatorUrl }),
          postLimiter: new PostRateLimiter(),
          invoiceLimiter: new InvoiceRateLimiter(),
          repaymentLimiter:
            options?.limiter ?? new InvoiceRateLimiter({ burstCap: 1000, hourCap: 1000 }),
        }),
      )
      .route(
        '/',
        myLoansRoutes({
          store: messages,
          authStore: auth,
          now,
          fxSpot: { latest: latestSpot },
          lnurlServer: LNURL_SERVER,
          ...(sparkStore === undefined ? {} : { storedSparkInvoices: sparkStore }),
        }),
      );
    return { app, messages, auth, clock, fetched };
  }

  function post(app: Hono, path: string, token = AUTHOR): Promise<Response> {
    return Promise.resolve(
      app.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}` } }),
    );
  }

  function openPartAttempt(
    amountSats: number,
    units: bigint,
    shareUnits: bigint,
    createdAt: Date,
  ): MessageInvoiceAttempt {
    return {
      id: crypto.randomUUID(),
      createdAt,
      messageId: CREDIT,
      payerAccountId: AUTHOR,
      authorAccountId: WALLET_GIVER,
      amountSats,
      lightningAddress: 'giver0@example.test',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: BOLT11,
      paymentHash: null,
      description: repaymentPartDescription(0, WALLET_GIVER, 0, units, shareUnits),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
  }

  function loans(app: Hono, headers: Record<string, string> = {}): Promise<Response> {
    return Promise.resolve(
      app.request('/me/loans', { headers: { authorization: `Bearer ${AUTHOR}`, ...headers } }),
    );
  }

  function openLoans(app: Hono, headers: Record<string, string> = {}): Promise<Response> {
    return Promise.resolve(app.request('/loans/open', { headers }));
  }

  async function addFundedLoan(
    messages: InMemoryMessageStore,
    options: {
      id: string;
      sats: number;
      fundedAt: Date;
      termDays: number;
      accountId: string;
      name: string;
      goalCurrency: GoalFiatCode | null;
      goalAmount: string | null;
      fiatAmount: string | null;
    },
  ): Promise<void> {
    await messages.create({
      id: options.id,
      accountId: options.accountId,
      name: options.name,
      text: 'loan',
      createdAt: new Date(Date.UTC(2027, 1, 21)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 0,
      goalSats: options.sats,
      goalRepayable: true,
      goalTermDays: options.termDays,
      goalFundedAt: options.fundedAt,
      ...(options.goalCurrency === null
        ? {}
        : { goalCurrency: options.goalCurrency, goalAmount: options.goalAmount }),
    });
    const currency = options.goalCurrency;
    const fiatAmount = options.fiatAmount;
    let fiat: {
      usd: string | null;
      chf: string | null;
      eur: string | null;
      php: string | null;
    } | null = null;
    if (currency !== null && fiatAmount !== null) {
      fiat = {
        usd: currency === 'USD' ? fiatAmount : null,
        chf: currency === 'CHF' ? fiatAmount : null,
        eur: currency === 'EUR' ? fiatAmount : null,
        php: currency === 'PHP' ? fiatAmount : null,
      };
    }
    const receiptId = `r-${options.id}`;
    await messages.recordZapReceipt(receiptId, options.id, options.sats, fiat);
    await messages.updateZapReceiptGift(receiptId, { payerAccountId: WALLET_GIVER });
    if (fiat !== null) {
      await indexGiftSnapshot(messages, receiptId, options.id, options.sats, fiat);
    }
  }

  interface OpenLoan {
    messageId: string;
    accountId: string;
    name: string;
    currency: string;
    outstanding: string | number;
    overdue: boolean;
  }

  function centsOf(amount: string): bigint {
    const whole = amount.split('.')[0] as string;
    const frac = amount.split('.')[1] as string;
    return BigInt(whole) * 100n + BigInt(frac);
  }

  function outstandingFromLedger(body: {
    currency: string;
    repayments: {
      amount: string | null;
      paidAmount: string | null;
      sats: number | null;
      paidSats: number;
    }[];
  }): string | number {
    if (body.currency === 'BTC') {
      return body.repayments.reduce((sum, line) => sum + (line.sats as number) - line.paidSats, 0);
    }
    const cents = body.repayments.reduce(
      (sum, line) => sum + centsOf(line.amount as string) - centsOf(line.paidAmount as string),
      0n,
    );
    return formatCents(cents);
  }

  async function withNip57<T>(run: () => Promise<T>): Promise<T> {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      return await run();
    } finally {
      nip57.mockRestore();
    }
  }

  it('marks who can receive and prices each due line on the public ledger', async () => {
    const { app } = await loanSetup();
    const res = await app.request(`/messages/${CREDIT}/repayment`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      daysDue: number;
      daysPaid: number;
      givers: { accountId: string; canReceive: boolean }[];
      repayments: { dayIndex: number; accountId: string; status: string; dueSats: number }[];
      next: { dayIndex: number; recipientAccountId: string; sats: number } | null;
    };
    expect(body.givers.map((giver) => [giver.accountId, giver.canReceive])).toEqual([
      [WALLET_GIVER, true],
      [NO_WALLET, false],
    ]);
    expect(
      body.repayments.map((line) => [line.dayIndex, line.accountId, line.status, line.dueSats]),
    ).toEqual([
      [0, NO_WALLET, 'due', 250],
      [0, WALLET_GIVER, 'due', 150],
      [1, NO_WALLET, 'due', 250],
      [1, WALLET_GIVER, 'due', 150],
    ]);
    expect(body.daysDue).toBe(2);
    expect(body.daysPaid).toBe(0);
    expect(body.next).toEqual({ dayIndex: 0, recipientAccountId: WALLET_GIVER, sats: 150 });
  });

  it('builds the public ledger and next share from one settlement snapshot', async () => {
    const { app, messages } = await loanSetup();
    for (const dayIndex of [0, 1]) {
      for (const recipientAccountId of [WALLET_GIVER, NO_WALLET]) {
        await messages.markRepaymentPaid({
          messageId: CREDIT,
          dayIndex,
          recipientAccountId,
          dueSats: 1,
          paidAt: new Date(MONDAY),
        });
      }
    }
    const settled = await messages.listRepayments(CREDIT);
    const repaymentReads = vi
      .spyOn(messages, 'listRepayments')
      .mockResolvedValueOnce([])
      .mockResolvedValue(settled);
    const partReads = vi.spyOn(messages, 'listRepaymentParts');

    const res = await app.request(`/messages/${CREDIT}/repayment`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      daysPaid: number;
      repayments: { status: string }[];
      next: { dayIndex: number; recipientAccountId: string; sats: number } | null;
    };
    expect(repaymentReads).toHaveBeenCalledTimes(1);
    expect(partReads).toHaveBeenCalledTimes(1);
    expect(body.daysPaid).toBe(0);
    expect(body.repayments.some((line) => line.status === 'due')).toBe(true);
    expect(body.next).toEqual({ dayIndex: 0, recipientAccountId: WALLET_GIVER, sats: 150 });
  });

  it('leaves dueSats null on lines that are not due and refuses a due fiat share without a spot', async () => {
    const early = await loanSetup({ now: Date.UTC(2027, 1, 27, 20) });
    const scheduled = (await (await early.app.request(`/messages/${CREDIT}/repayment`)).json()) as {
      repayments: { status: string; dueSats: number | null }[];
    };
    expect(scheduled.repayments.every((line) => line.status === 'scheduled')).toBe(true);
    expect(scheduled.repayments.every((line) => line.dueSats === null)).toBe(true);
    const fiat = await loanSetup({
      goalCurrency: 'USD',
      givers: [{ id: NO_WALLET, sats: 500, wallet: false }],
    });
    // Every due share waits for a giver without a wallet; the missing spot still answers 503.
    const res = await fiat.app.request(`/messages/${CREDIT}/repayment`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Ask amount is unavailable' });
    const single = await post(fiat.app, `/messages/${CREDIT}/repayment`);
    expect(single.status).toBe(503);
    expect(await single.json()).toEqual({ error: 'Ask amount is unavailable' });
    const priced = await loanSetup({
      goalCurrency: 'USD',
      rate: true,
      givers: [{ id: NO_WALLET, sats: 500, wallet: false }],
    });
    const pricedBody = (await (
      await priced.app.request(`/messages/${CREDIT}/repayment`)
    ).json()) as { repayments: { dueSats: number | null }[] };
    expect(pricedBody.repayments[0]?.dueSats).toBe(4000);
  });

  it('answers 503 when an amount repayment maximum has no spot price', async () => {
    const { app } = await loanSetup({
      goalCurrency: 'USD',
      givers: [{ id: WALLET_GIVER, sats: 500, wallet: true }],
    });
    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '1.00' }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Ask amount is unavailable' });
    const aboveMaximum = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '9.00' }),
    });
    expect(aboveMaximum.status).toBe(503);
    expect(await aboveMaximum.json()).toEqual({ error: 'Ask amount is unavailable' });
  });

  it('prices every figure of one response at one read of the spot', async () => {
    let reads = 0;
    // Each read halves the rate, so a second read would show in the figures.
    const rates = async (): Promise<FxSpotQuote> => {
      reads += 1;
      return spot({ USD: reads === 1 ? '100000.00' : '50000.00' });
    };
    const { app, messages } = await loanSetup({ goalCurrency: 'USD', rates });
    const body = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as {
      repayments: { dayIndex: number; accountId: string; dueSats: number | null }[];
      next: { dayIndex: number; recipientAccountId: string; sats: number };
    };
    expect(reads).toBe(1);
    expect(body.next).toEqual({ dayIndex: 0, recipientAccountId: WALLET_GIVER, sats: 1500 });
    const line = body.repayments.find(
      (item) => item.dayIndex === 0 && item.accountId === WALLET_GIVER,
    );
    expect(line?.dueSats).toBe(1500);
    await messages.create({
      id: SECOND_CREDIT,
      accountId: AUTHOR,
      name: 'Ada',
      text: 'second loan',
      createdAt: new Date(Date.UTC(2027, 1, 28)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 0,
      goalSats: 1000,
      goalRepayable: true,
      goalTermDays: 10,
      goalCurrency: 'USD',
      goalAmount: '10.00',
    });
    reads = 0;
    const listed = await loans(app);
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { loans: unknown[] }).loans).toHaveLength(2);
    expect(reads).toBe(1);
  });

  it('reads no spot when nothing needs pricing', async () => {
    const rates = async (): Promise<FxSpotQuote> => {
      throw new Error('fx.rate.missing');
    };
    // Funding day: nothing is due yet.
    const today = await loanSetup({
      goalCurrency: 'USD',
      rates,
      now: Date.UTC(2027, 1, 27, 20),
    });
    const due = await post(today.app, `/messages/${CREDIT}/repayment/due`);
    expect(due.status).toBe(200);
    expect(await due.json()).toEqual({ bills: [], waiting: [] });
    expect((await today.app.request(`/messages/${CREDIT}/repayment`)).status).toBe(200);
    const single = await post(today.app, `/messages/${CREDIT}/repayment`);
    expect(single.status).toBe(400);
    expect(await single.json()).toEqual({ error: 'Nothing is due' });
    // A repaid fiat loan is left out without pricing even through the amount form.
    const repaid = await loanSetup({ goalCurrency: 'USD', rates });
    for (const dayIndex of [0, 1]) {
      for (const recipientAccountId of [WALLET_GIVER, NO_WALLET]) {
        await repaid.messages.markRepaymentPaid({
          messageId: CREDIT,
          dayIndex,
          recipientAccountId,
          dueSats: 1,
          paidAt: new Date(MONDAY),
        });
      }
    }
    const amount = await repaid.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.01' }),
    });
    expect(amount.status).toBe(400);
    expect(await amount.json()).toEqual({ error: 'Nothing is due' });

    // A collecting giver with a zero-cent snapshot has no slice to price.
    await repaid.messages.create({
      id: SECOND_CREDIT,
      accountId: AUTHOR,
      name: 'Ada',
      text: 'second loan',
      createdAt: new Date(Date.UTC(2027, 1, 28)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 0,
      goalSats: 1000,
      goalRepayable: true,
      goalTermDays: 10,
      goalCurrency: 'USD',
      goalAmount: '10.00',
    });
    await repaid.messages.recordZapReceipt('r-zero-fiat', SECOND_CREDIT, 21, null);
    await repaid.messages.updateZapReceiptGift('r-zero-fiat', {
      payerAccountId: WALLET_GIVER,
    });
    const listed = await loans(repaid.app);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { loans: Record<string, unknown>[] };
    expect(body.loans).toEqual([
      expect.objectContaining({ messageId: SECOND_CREDIT, totalSats: 0, maxSats: null }),
    ]);
  });

  it('answers 503 when the spot store fails while a due fiat share needs a price', async () => {
    const rates = async (): Promise<FxSpotQuote> => {
      throw new Error('fx.rate.missing');
    };
    const { app } = await loanSetup({ goalCurrency: 'USD', rates });
    const due = await post(app, `/messages/${CREDIT}/repayment/due`);
    expect(due.status).toBe(503);
    expect(await due.json()).toEqual({ error: 'Ask amount is unavailable' });
    const single = await post(app, `/messages/${CREDIT}/repayment`);
    expect(single.status).toBe(503);
    expect(await single.json()).toEqual({ error: 'Ask amount is unavailable' });
    const ledger = await app.request(`/messages/${CREDIT}/repayment`);
    expect(ledger.status).toBe(503);
    expect(await ledger.json()).toEqual({ error: 'Ask amount is unavailable' });
  });

  it('skips a giver who cannot receive and bills the next share', async () => {
    await withNip57(async () => {
      const { app, messages } = await loanSetup();
      const res = await post(app, `/messages/${CREDIT}/repayment`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ pr: BOLT11, amountSats: 150, sparkInvoice: null });
      const [attempt] = await messages.listInvoiceAttempts(5);
      expect(attempt?.description).toBe(`repay:0:${WALLET_GIVER}`);
      expect(attempt?.authorAccountId).toBe(WALLET_GIVER);
    });
  });

  it('answers cannot_receive when every due share waits for a giver without a wallet', async () => {
    const { app } = await loanSetup({ givers: [{ id: NO_WALLET, sats: 500, wallet: false }] });
    const res = await post(app, `/messages/${CREDIT}/repayment`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'A giver has no Lightning address',
      code: 'cannot_receive',
    });
    const bills = await post(app, `/messages/${CREDIT}/repayment/due`);
    expect(bills.status).toBe(200);
    expect(((await bills.json()) as { bills: unknown[] }).bills).toEqual([]);
  });

  it('bills day 0 for an early credit on 2026-11-28, the earliest start', async () => {
    await withNip57(async () => {
      const { app } = await loanSetup({
        messageId: EARLY_CREDIT,
        now: DAY_ZERO,
        fundedAt: FILLED_EARLY,
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 300, wallet: true }],
      });
      const res = await post(app, `/messages/${EARLY_CREDIT}/repayment/due`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        bills: { dayIndex: number; amountSats: number }[];
        waiting: unknown[];
      };
      expect(body.bills).toHaveLength(1);
      expect(body.bills[0]).toMatchObject({ dayIndex: 0, amountSats: 300 });
      expect(body.waiting).toEqual([]);
    });
  });

  it('returns day 0 as the next due share for an early credit on 2026-11-28', async () => {
    await withNip57(async () => {
      const { app, messages } = await loanSetup({
        messageId: EARLY_CREDIT,
        now: DAY_ZERO,
        fundedAt: FILLED_EARLY,
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 300, wallet: true }],
      });
      const res = await post(app, `/messages/${EARLY_CREDIT}/repayment`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ pr: BOLT11, amountSats: 300, sparkInvoice: null });
      const [attempt] = await messages.listInvoiceAttempts(5);
      expect(attempt?.description).toBe(`repay:0:${WALLET_GIVER}`);
    });
  });

  it('has nothing due for an early credit on 2026-11-27, then due and behind from 2026-11-28', async () => {
    const { app, clock } = await loanSetup({
      messageId: EARLY_CREDIT,
      now: BEFORE_DAY_ZERO,
      fundedAt: FILLED_EARLY,
      termDays: 3,
      givers: [{ id: WALLET_GIVER, sats: 300, wallet: true }],
    });
    const before = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(before).toMatchObject({
      messageId: EARLY_CREDIT,
      daysDue: 0,
      due: { behindDays: 0 },
      next: { dueOn: '2026-11-28' },
    });
    clock.now = DAY_ZERO;
    const first = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(first).toMatchObject({
      messageId: EARLY_CREDIT,
      daysDue: 1,
      due: { behindDays: 0 },
      next: { dueOn: '2026-11-29', sats: 100, amount: null },
    });
    clock.now = Date.UTC(2026, 10, 29, 12);
    const behind = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(behind).toMatchObject({
      daysDue: 2,
      due: { behindDays: 1 },
      next: { dueOn: '2026-11-30', sats: 100, amount: null },
    });
    const ledger = (await (await app.request(`/messages/${EARLY_CREDIT}/repayment`)).json()) as {
      startsOn: string | null;
      repayments: { dayIndex: number; dueOn: string | null }[];
      next: { dayIndex: number } | null;
    };
    expect(ledger.startsOn).toBe('2026-11-28');
    expect(ledger.repayments.find((line) => line.dayIndex === 0)?.dueOn).toBe('2026-11-28');
    expect(ledger.next?.dayIndex).toBe(0);
  });

  it('has nothing due for the default early credit before its start on 2026-11-28', async () => {
    const { app } = await loanSetup({
      now: BEFORE_DAY_ZERO,
      fundedAt: FILLED_EARLY,
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 300, wallet: true }],
    });
    const bills = await post(app, `/messages/${CREDIT}/repayment/due`);
    expect(bills.status).toBe(200);
    expect(await bills.json()).toEqual({ bills: [], waiting: [] });
    const share = await post(app, `/messages/${CREDIT}/repayment`);
    expect(share.status).toBe(400);
    expect(await share.json()).toEqual({ error: 'Nothing is due' });
    const loan = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(loan).toMatchObject({
      messageId: CREDIT,
      daysDue: 0,
      due: { behindDays: 0 },
      next: { dueOn: '2026-11-28' },
    });
  });

  it('bills every payable share at once and lists the shares that wait', async () => {
    await withNip57(async () => {
      const limiter = new InvoiceRateLimiter({ burstCap: 1, hourCap: 20 });
      const { app, messages } = await loanSetup({ limiter });
      const res = await post(app, `/messages/${CREDIT}/repayment/due`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { bills: unknown[]; waiting: unknown[] };
      const bill = {
        recipientAccountId: WALLET_GIVER,
        name: 'Giver 0',
        username: 'giver0',
        amountSats: 150,
        amount: null,
        pr: BOLT11,
        sparkInvoice: null,
      };
      expect(body.bills).toEqual([
        { dayIndex: 0, ...bill },
        { dayIndex: 1, ...bill },
      ]);
      const wait = {
        recipientAccountId: NO_WALLET,
        name: 'Giver 1',
        username: 'giver1',
        amountSats: 250,
        amount: null,
      };
      expect(body.waiting).toEqual([
        { dayIndex: 0, ...wait },
        { dayIndex: 1, ...wait },
      ]);
      const attempts = await messages.listInvoiceAttempts(10);
      expect(attempts.map((row) => row.description).sort()).toEqual([
        `repay:0:${WALLET_GIVER}`,
        `repay:1:${WALLET_GIVER}`,
      ]);
      // Both bills are open: a second call reuses them and needs no limiter hit.
      const again = await post(app, `/messages/${CREDIT}/repayment/due`);
      expect(again.status).toBe(200);
      expect(((await again.json()) as { bills: unknown[] }).bills).toEqual(body.bills);
      expect(await messages.listInvoiceAttempts(10)).toHaveLength(2);
      const single = await post(app, `/messages/${CREDIT}/repayment`);
      expect(await single.json()).toEqual({ pr: BOLT11, amountSats: 150, sparkInvoice: null });
      expect(await messages.listInvoiceAttempts(10)).toHaveLength(2);
    });
  });

  it('hands out the Spark invoice with each bill for a wallet-backed giver', async () => {
    await withNip57(async () => {
      const { app } = await loanSetup({
        sparkInvoices: true,
        givers: [{ id: WALLET_GIVER, sats: 42, wallet: true, sparkPubkey: WALLET_PUBKEY }],
      });
      const res = await post(app, `/messages/${CREDIT}/repayment/due`);
      const body = (await res.json()) as { bills: { amountSats: number; sparkInvoice: string }[] };
      expect(body.bills.map((bill) => bill.amountSats)).toEqual([21, 21]);
      expect(body.bills.every((bill) => bill.sparkInvoice.startsWith('spark1'))).toBe(true);
    });
  });

  it('caps one call at 60 bills and leaves the rest for the next call', async () => {
    await withNip57(async () => {
      const { app, messages } = await loanSetup({
        termDays: 65,
        fundedAt: new Date(Date.UTC(2026, 10, 2, 12)),
        givers: [{ id: WALLET_GIVER, sats: 65, wallet: true }],
      });
      const first = (await (await post(app, `/messages/${CREDIT}/repayment/due`)).json()) as {
        bills: { dayIndex: number; amountSats: number }[];
      };
      expect(first.bills).toHaveLength(REPAYMENT_BILLS_MAX);
      expect(first.bills[0]?.dayIndex).toBe(0);
      expect(first.bills[59]?.dayIndex).toBe(59);
      for (const bill of first.bills) {
        await messages.markRepaymentPaid({
          messageId: CREDIT,
          dayIndex: bill.dayIndex,
          recipientAccountId: WALLET_GIVER,
          dueSats: bill.amountSats,
          paidAt: new Date(MONDAY),
        });
      }
      const rest = (await (await post(app, `/messages/${CREDIT}/repayment/due`)).json()) as {
        bills: { dayIndex: number }[];
      };
      expect(rest.bills.map((bill) => bill.dayIndex)).toEqual([60, 61, 62, 63, 64]);
    });
  });

  it('does not price a payable fiat share after sixty stored bills', async () => {
    const rates = vi.fn<() => Promise<FxSpotQuote>>(() => Promise.reject(new Error('spot down')));
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '0.61',
      termDays: REPAYMENT_BILLS_MAX + 1,
      fundedAt: new Date(Date.UTC(2026, 10, 2, 12)),
      rates,
      givers: [
        {
          id: WALLET_GIVER,
          sats: REPAYMENT_BILLS_MAX + 1,
          wallet: true,
          fiatAmount: '0.61',
        },
      ],
    });
    for (let dayIndex = 0; dayIndex < REPAYMENT_BILLS_MAX; dayIndex += 1) {
      await messages.recordInvoiceAttempt({
        ...openPartAttempt(7, 1n, 1n, new Date(clock.now)),
        description: repaymentDescription(dayIndex, WALLET_GIVER),
      });
    }

    const response = await post(app, `/messages/${CREDIT}/repayment/due`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { bills: { amountSats: number }[] };
    expect(body.bills).toHaveLength(REPAYMENT_BILLS_MAX);
    expect(body.bills.every((bill) => bill.amountSats === 7)).toBe(true);
    expect(rates).not.toHaveBeenCalled();
  });

  it('skips payable shares past the cap before looking anything up', async () => {
    await withNip57(async () => {
      const lookups: number[] = [];
      for (const termDays of [REPAYMENT_BILLS_MAX, REPAYMENT_BILLS_MAX + 5]) {
        const { app, auth } = await loanSetup({
          termDays,
          fundedAt: new Date(Date.UTC(2026, 10, 2, 12)),
          givers: [{ id: WALLET_GIVER, sats: termDays, wallet: true }],
        });
        const getAccount = vi.spyOn(auth, 'getAccount');
        const res = await post(app, `/messages/${CREDIT}/repayment/due`);
        expect(((await res.json()) as { bills: unknown[] }).bills).toHaveLength(
          REPAYMENT_BILLS_MAX,
        );
        lookups.push(getAccount.mock.calls.length);
      }
      expect(lookups[1]).toBe(lookups[0]);
    });
  });

  it('prices fiat bills at the current rate and refuses them without one', async () => {
    await withNip57(async () => {
      const rates = vi.fn<() => Promise<FxSpotQuote>>(() =>
        Promise.resolve(spot({ USD: '100000.00' })),
      );
      const priced = await loanSetup({ goalCurrency: 'USD', rates });
      const body = (await (await post(priced.app, `/messages/${CREDIT}/repayment/due`)).json()) as {
        bills: { amount: string; amountSats: number }[];
        waiting: { amount: string; amountSats: number }[];
      };
      expect(body.bills[0]).toMatchObject({ amount: '1.50', amountSats: 1500 });
      expect(body.waiting[0]).toMatchObject({ amount: '2.50', amountSats: 2500 });
      expect(rates).toHaveBeenCalledTimes(1);
      const unpriced = await loanSetup({ goalCurrency: 'USD' });
      const res = await post(unpriced.app, `/messages/${CREDIT}/repayment/due`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'Ask amount is unavailable' });
      const broken = await loanSetup({
        goalCurrency: 'USD',
        rates: () => Promise.reject(new Error('spot down')),
      });
      const failed = await post(broken.app, `/messages/${CREDIT}/repayment/due`);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: 'Ask amount is unavailable' });
      const noAmount = await loanSetup({ goalCurrency: 'USD', goalAmount: null });
      const missing = await post(noAmount.app, `/messages/${CREDIT}/repayment/due`);
      expect(missing.status).toBe(503);
      expect(await missing.json()).toEqual({ error: 'Ask amount is unavailable' });
    });
  });

  it('requires a spot only after a due batch reaches an unreserved fiat share', async () => {
    const rates = vi.fn<() => Promise<FxSpotQuote | null>>(() => Promise.resolve(null));
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '0.02',
      termDays: 2,
      rates,
      givers: [{ id: WALLET_GIVER, sats: 2, wallet: false, fiatAmount: '0.02' }],
    });
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(17, 1n, 1n, new Date(clock.now)),
      description: repaymentDescription(0, WALLET_GIVER),
    });

    const response = await post(app, `/messages/${CREDIT}/repayment/due`);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Ask amount is unavailable' });
    expect(rates).toHaveBeenCalledTimes(1);
  });

  it('keeps the guards of the single pay route', async () => {
    const { app } = await loanSetup();
    expect(
      (await app.request(`/messages/${CREDIT}/repayment/due`, { method: 'POST' })).status,
    ).toBe(401);
    expect((await post(app, `/messages/${SECOND_CREDIT}/repayment/due`)).status).toBe(404);
    const rules = await loanSetup({ rules: false });
    const refused = await post(rules.app, `/messages/${CREDIT}/repayment/due`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'missing_requirements' });
    const open = await loanSetup({ fundedAt: null });
    expect((await post(open.app, `/messages/${CREDIT}/repayment/due`)).status).toBe(404);
    const today = await loanSetup({ now: Date.UTC(2027, 1, 27, 20) });
    const nothing = await post(today.app, `/messages/${CREDIT}/repayment/due`);
    expect(nothing.status).toBe(200);
    expect(await nothing.json()).toEqual({ bills: [], waiting: [] });
    const unsigned = await loanSetup({ eventId: null });
    const notYet = await post(unsigned.app, `/messages/${CREDIT}/repayment/due`);
    expect(notYet.status).toBe(400);
    expect(await notYet.json()).toEqual({ error: 'This message cannot be paid yet' });
    const limited = await loanSetup({
      limiter: new InvoiceRateLimiter({ burstCap: 0, hourCap: 0 }),
    });
    const tooMany = await post(limited.app, `/messages/${CREDIT}/repayment/due`);
    expect(tooMany.status).toBe(429);
    expect(tooMany.headers.get('Retry-After')).toBe('10');
    expect(await tooMany.json()).toEqual({ error: 'Too many payments' });
    const single = await post(limited.app, `/messages/${CREDIT}/repayment`);
    expect(single.status).toBe(429);
    expect(single.headers.get('Retry-After')).toBe('10');
  });

  it('checks the wallet again when billing a share that was payable a moment ago', async () => {
    for (const [path, gone] of [
      [`/messages/${CREDIT}/repayment`, false],
      [`/messages/${CREDIT}/repayment/due`, false],
      [`/messages/${CREDIT}/repayment`, true],
    ] as const) {
      const { app, auth } = await loanSetup({
        givers: [{ id: WALLET_GIVER, sats: 300, wallet: true }],
        now: Date.UTC(2027, 1, 28, 12),
      });
      const getAccount = auth.getAccount.bind(auth);
      let reads = 0;
      vi.spyOn(auth, 'getAccount').mockImplementation(async (id) => {
        const account = await getAccount(id);
        if (id !== WALLET_GIVER || account === undefined) {
          return account;
        }
        reads += 1;
        // The first read decides the plan; the wallet or the account is gone at billing.
        if (reads === 1) {
          return account;
        }
        return gone ? undefined : { ...account, sparkPubkeyVerifiedAt: null };
      });
      const res = await post(app, path);
      const body = (await res.json()) as Record<string, unknown>;
      if (path.endsWith('/due')) {
        expect(res.status).toBe(200);
        expect(body).toMatchObject({ bills: [], waiting: [{ recipientAccountId: WALLET_GIVER }] });
      } else {
        expect(res.status).toBe(400);
        expect(body).toEqual({ error: 'A giver has no Lightning address', code: 'cannot_receive' });
      }
    }
  });

  it('moves a share whose wallet refuses the zap to waiting and asks that wallet once', async () => {
    const { app, messages, fetched } = await loanSetup({ allowsNostr: false });
    const res = await post(app, `/messages/${CREDIT}/repayment/due`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bills: unknown[];
      waiting: { dayIndex: number; recipientAccountId: string }[];
    };
    expect(body.bills).toEqual([]);
    expect(body.waiting.map((line) => [line.dayIndex, line.recipientAccountId])).toEqual([
      [0, NO_WALLET],
      [0, WALLET_GIVER],
      [1, NO_WALLET],
      [1, WALLET_GIVER],
    ]);
    expect(fetched.filter((url) => url.includes('/.well-known/lnurlp/'))).toHaveLength(1);
    expect(await messages.listInvoiceAttempts(5)).toEqual([]);
  });

  it('closes a collecting loan idempotently and reports the collected amount', async () => {
    // The store stamps receipts with the system clock and the close counts only
    // receipts recorded through the route clock `now()`; both read one clock.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now()));
    try {
      const { app, messages } = await readyCredit({
        fundedAt: null,
        goalCurrency: 'USD',
        goalAmount: '2.10',
        rate: true,
      });
      const first = await app.request(`/messages/${CREDIT}/repayment/close`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(first.status).toBe(200);
      const body = (await first.json()) as {
        fundedAt: string;
        closedAt: string;
        collectedSats: number;
        collectedAmount: string | null;
      };
      expect(body.collectedSats).toBe(21);
      expect(body.collectedAmount).toBe('0.21');
      expect(body.fundedAt).toBe(body.closedAt);
      expect(await (await app.request(`/messages/${CREDIT}/repayment`)).json()).toMatchObject({
        closedAt: body.closedAt,
      });
      const again = await app.request(`/messages/${CREDIT}/repayment/close`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(body);
      expect((await messages.getById(CREDIT))?.goalClosedAt).toBeInstanceOf(Date);
      const noAuth = await app.request(`/messages/${CREDIT}/repayment/close`, { method: 'POST' });
      expect(noAuth.status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the close receipt fixed when an existing gift invoice settles later', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now()));
    try {
      const { app, messages } = await readyCredit({
        fundedAt: null,
        goalCurrency: 'USD',
        goalAmount: '2.10',
        rate: true,
      });
      await messages.recordInvoiceAttempt({
        ...openPartAttempt(7, 7n, 21n, new Date(now() - 1_000)),
        payerAccountId: GIVER,
        authorAccountId: AUTHOR,
        description: null,
      });
      const first = await app.request(`/messages/${CREDIT}/repayment/close`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(first.status).toBe(200);
      const closed = await first.json();

      vi.setSystemTime(new Date(now() + 86_400_000));
      await messages.recordZapReceipt('late-named-gift', CREDIT, 5, {
        usd: '0.05',
        chf: null,
        eur: null,
        php: null,
      });
      await messages.updateZapReceiptGift('late-named-gift', { payerAccountId: GIVER });
      await messages.recordZapReceipt('late-anonymous-gift', CREDIT, 2, null);

      const again = await app.request(`/messages/${CREDIT}/repayment/close`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(closed);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the message lock before collecting the close response snapshot', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now()));
    try {
      const { app, messages } = await readyCredit({ fundedAt: null });
      const preview = vi.spyOn(messages, 'previewCreditPayerSnapshot');
      const unassigned = vi.spyOn(messages, 'sumUnassignedCreditSats');
      const withMessageLock = messages.withMessageLock.bind(messages);
      let injected = false;
      vi.spyOn(messages, 'withMessageLock').mockImplementation(async (messageId, run) => {
        if (!injected) {
          injected = true;
          await messages.recordZapReceipt('r-between-snapshot-and-close', CREDIT, 5, null);
        }
        return withMessageLock(messageId, run);
      });

      const response = await app.request(`/messages/${CREDIT}/repayment/close`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ collectedSats: 26 });
      expect(preview).toHaveBeenCalledWith(CREDIT, 'USD', 'closed', false);
      expect(unassigned).toHaveBeenCalledWith(CREDIT, true, 'closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports named and anonymous fiat received through close after natural funding', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now()));
    try {
      const { app, messages } = await readyCredit({ goalCurrency: 'USD', rate: true });
      await messages.recordZapReceipt('r-after-funding', CREDIT, 5, {
        usd: '0.05',
        chf: null,
        eur: null,
        php: null,
      });
      await messages.updateZapReceiptGift('r-after-funding', { payerAccountId: GIVER });
      await messages.recordZapReceipt('r-anonymous-after-funding', CREDIT, 4, {
        usd: '0.04',
        chf: null,
        eur: null,
        php: null,
      });
      vi.spyOn(messages, 'listCreditPayers').mockResolvedValue([
        {
          accountId: GIVER,
          sats: 21,
          usd: '0.21',
          chf: null,
          eur: null,
          php: null,
        },
      ]);

      const response = await app.request(`/messages/${CREDIT}/repayment/close`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ collectedSats: 30, collectedAmount: '0.30' });

      const repeated = await app.request(`/messages/${CREDIT}/repayment/close`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toEqual(body);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats an empty frozen fiat snapshot as zero debt on every loan route', async () => {
    const { app, messages } = await loanSetup({
      fundedAt: null,
      goalCurrency: 'USD',
      goalAmount: null,
      rate: true,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await messages.updateZapReceiptGift(`r-${WALLET_GIVER}`, { payerAccountId: null });

    const close = await post(app, `/messages/${CREDIT}/repayment/close`);
    expect(close.status).toBe(200);
    const closeBody = await close.json();
    expect(closeBody).toMatchObject({ collectedSats: 21, collectedAmount: '0.00' });
    expect((await messages.getById(CREDIT))?.goalDebtFrozen).toBe(true);

    await messages.updateZapReceiptGift(`r-${WALLET_GIVER}`, {
      payerAccountId: WALLET_GIVER,
    });
    const repeated = await post(app, `/messages/${CREDIT}/repayment/close`);
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(closeBody);

    const status = await app.request(`/messages/${CREDIT}/repayment`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      givers: [
        expect.objectContaining({
          accountId: WALLET_GIVER,
          givenSats: 21,
          givenAmount: '0.00',
        }),
      ],
      repayments: [],
      unassignedSats: 0,
    });

    const prepay = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.01' }),
    });
    expect(prepay.status).toBe(400);
    expect(await prepay.json()).toEqual({ error: 'Nothing is due' });

    const listed = await loans(app);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ loans: [] });
  });

  it('rechecks the loan author under the close lock', async () => {
    const { app, messages } = await readyCredit({ fundedAt: null });
    const row = await messages.getById(CREDIT);
    const getById = vi
      .spyOn(messages, 'getById')
      .mockResolvedValueOnce(row)
      .mockResolvedValue({ ...(row as NonNullable<typeof row>), accountId: 'survivor' });

    const response = await app.request(`/messages/${CREDIT}/repayment/close`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });

    expect(response.status).toBe(404);
    getById.mockRestore();
    expect((await messages.getById(CREDIT))?.goalClosedAt).toBeNull();
  });

  it('refuses a gift on a closed credit and mints nothing', async () => {
    const { app, messages } = await readyCredit({ fundedAt: null });
    const closed = await app.request(`/messages/${CREDIT}/repayment/close`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });
    expect(closed.status).toBe(200);
    const before = (await messages.listInvoiceAttempts(10)).length;
    const gift = await app.request(`/messages/${CREDIT}/invoice`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc', 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 1 }),
    });
    expect(gift.status).toBe(409);
    expect(await gift.json()).toEqual({
      error: 'This credit no longer collects',
      code: 'credit_closed',
    });
    const attempts = await messages.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(before + 1);
    expect(attempts[0]).toMatchObject({ result: 'credit_closed', pr: null });
  });

  it('uses amount_too_high only above an unblocked receivable total', async () => {
    await withNip57(async () => {
      const { app, messages } = await readyCredit({ termDays: 3 });
      const tooHigh = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc', 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '22' }),
      });
      expect(tooHigh.status).toBe(400);
      expect(await tooHigh.json()).toMatchObject({
        error: 'Amount is above what is left',
        code: 'amount_too_high',
        maxSats: 21,
        maxAmount: null,
      });
      expect(await messages.listInvoiceAttempts(10)).toHaveLength(0);
      const invalid = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc', 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '1.5' }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: 'Invalid amount', code: 'invalid_amount' });
      const paid = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc', 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '21' }),
      });
      expect(paid.status).toBe(200);
      const body = (await paid.json()) as {
        amountSats: number;
        amount: string | null;
        bills: { dayIndex: number; amountSats: number }[];
        waiting: unknown[];
      };
      expect(body.amountSats).toBe(21);
      expect(body.amount).toBeNull();
      expect(body.bills.map((bill) => [bill.dayIndex, bill.amountSats])).toEqual([
        [0, 7],
        [1, 7],
        [2, 7],
      ]);
      expect(body.waiting).toEqual([]);
    });
  });

  it('sums fiat maxSats from the separately rounded bills', async () => {
    const rates = async (): Promise<FxSpotQuote> => spot({ USD: '300000.00' });
    const { app } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '0.03',
      rates,
      termDays: 3,
      givers: [{ id: WALLET_GIVER, sats: 3, wallet: true, fiatAmount: '0.03' }],
    });

    const tooHigh = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.04' }),
    });
    expect(tooHigh.status).toBe(400);
    expect(await tooHigh.json()).toMatchObject({
      code: 'amount_too_high',
      maxSats: 9,
      maxAmount: '0.03',
    });
    expect(await (await loans(app)).json()).toMatchObject({
      loans: [{ totalSats: 9, maxSats: 9, maxAmount: '0.03' }],
    });
  });

  it.each(['claim-only legacy', 'legacy after a part'] as const)(
    'stops every advertised maximum before a %s blocker and conflicts above that prefix',
    async (kind) => {
      await withNip57(async () => {
        const { app, messages, clock } = await loanSetup({
          termDays: 3,
          givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
        });
        if (kind === 'claim-only legacy') {
          const paymentHash = 'ac'.repeat(32);
          await messages.recordInvoiceAttempt({
            ...openPartAttempt(7, 7n, 7n, new Date(clock.now - 30 * 86_400_000)),
            paymentHash,
            description: repaymentDescription(1, WALLET_GIVER),
          });
          expect(
            await messages.claimZapPayment(paymentHash, 'claim-only-legacy', new Date(clock.now)),
          ).toBe(true);
        } else {
          await messages.markRepaymentPartPaid({
            messageId: CREDIT,
            dayIndex: 1,
            recipientAccountId: WALLET_GIVER,
            partIndex: 0,
            units: 2n,
            sats: 2,
            shareUnits: 7n,
            paidAt: new Date(clock.now),
          });
          await messages.recordInvoiceAttempt({
            ...openPartAttempt(7, 7n, 7n, new Date(clock.now)),
            description: repaymentDescription(1, WALLET_GIVER),
          });
        }

        expect(await (await loans(app)).json()).toMatchObject({
          loans: [{ maxSats: 7, maxAmount: null }],
        });
        const blocked = await app.request(`/messages/${CREDIT}/repayment`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${AUTHOR}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ amount: kind === 'claim-only legacy' ? '21' : '19' }),
        });
        expect(blocked.status).toBe(409);
        expect(await blocked.json()).toEqual({
          error: 'A payment for this share is still open',
        });

        const maximum = await app.request(`/messages/${CREDIT}/repayment`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${AUTHOR}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ amount: '7' }),
        });
        expect(maximum.status).toBe(200);
        expect(await maximum.json()).toMatchObject({
          amountSats: 7,
          amount: null,
          bills: [{ dayIndex: 0, amountSats: 7 }],
        });
      });
    },
  );

  it('does not auto-close a naturally funded loan on its first prepayment', async () => {
    await withNip57(async () => {
      const { app, messages } = await readyCredit();

      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc', 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '21' }),
      });

      expect(response.status).toBe(200);
      expect((await messages.getById(CREDIT))?.goalClosedAt).toBeNull();
    });
  });

  it('reuses an open prepay bill when it fits within the requested amount', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(10, 10n, 21n, new Date(clock.now)));

    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '10' }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      amountSats: number;
      bills: Array<{ amountSats: number; pr: string }>;
    };
    expect(body.amountSats).toBe(10);
    expect(body.bills).toEqual([expect.objectContaining({ amountSats: 10, pr: BOLT11 })]);
    expect(await messages.listInvoiceAttempts(10)).toHaveLength(1);
  });

  it('ignores unsuccessful and invoice-less attempts in the due plan', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(21, 21n, 21n, new Date(clock.now)),
      result: 'unreachable',
    });
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(21, 21n, 21n, new Date(clock.now)),
      pr: null,
    });

    const response = await app.request(`/messages/${CREDIT}/repayment`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      next: expect.objectContaining({ sats: 21 }),
    });
  });

  it('reserves a claimed part until its missing settlement row is repaired', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    const paymentHash = 'ab'.repeat(32);
    const receiptEventId = 'claim-only-part';
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(21, 21n, 21n, new Date(clock.now - 30 * 86_400_000)),
      paymentHash,
    });
    await messages.claimZapPayment(paymentHash, receiptEventId, new Date(clock.now));

    const statusBefore = await app.request(`/messages/${CREDIT}/repayment`);
    expect(statusBefore.status).toBe(200);
    expect(await statusBefore.json()).toMatchObject({
      repayments: [expect.objectContaining({ status: 'due' })],
    });
    const single = await post(app, `/messages/${CREDIT}/repayment`);
    const due = await post(app, `/messages/${CREDIT}/repayment/due`);
    const amount = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${AUTHOR}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ amount: '21' }),
    });
    for (const response of [single, due, amount]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'A payment for this share is still open' });
    }
    expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(1);

    await expect(
      messages.settleRepaymentPayment(paymentHash, receiptEventId, new Date(clock.now), {
        kind: 'part',
        messageId: CREDIT,
        dayIndex: 0,
        recipientAccountId: WALLET_GIVER,
        partIndex: 0,
        units: 21n,
        sats: 21,
        shareUnits: 21n,
        paidAt: new Date(clock.now),
      }),
    ).resolves.toBe(true);
    const statusAfter = await app.request(`/messages/${CREDIT}/repayment`);
    expect(await statusAfter.json()).toMatchObject({
      repayments: [expect.objectContaining({ status: 'paid' })],
    });
  });

  it('rejects a claimed fiat part without its settlement row', async () => {
    let reads = 0;
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '0.21',
      termDays: 1,
      rates: async () => {
        reads += 1;
        return spot({ USD: '100000.00' });
      },
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true, fiatAmount: '0.21' }],
    });
    const paymentHash = 'ad'.repeat(32);
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(21, 21n, 21n, new Date(clock.now - 30 * 86_400_000)),
      paymentHash,
    });
    await messages.claimZapPayment(paymentHash, 'claim-only-fiat-part', new Date(clock.now));

    expect((await app.request(`/messages/${CREDIT}/repayment`)).status).toBe(200);
    expect((await loans(app)).status).toBe(200);
    const single = await post(app, `/messages/${CREDIT}/repayment`);
    const due = await post(app, `/messages/${CREDIT}/repayment/due`);
    const amount = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${AUTHOR}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ amount: '0.21' }),
    });
    for (const response of [single, due, amount]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'A payment for this share is still open' });
    }
    expect(reads).toBe(0);
  });

  it('keeps the blocking-share 409 when a later fiat share has no spot', async () => {
    const rates = vi.fn<() => Promise<FxSpotQuote | null>>(() => Promise.resolve(null));
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '0.20',
      termDays: 2,
      rates,
      givers: [{ id: WALLET_GIVER, sats: 20, wallet: true, fiatAmount: '0.20' }],
    });
    const paymentHash = 'ae'.repeat(32);
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(10, 10n, 10n, new Date(clock.now - 30 * 86_400_000)),
      paymentHash,
    });
    expect(
      await messages.claimZapPayment(paymentHash, 'claim-only-first', new Date(clock.now)),
    ).toBe(true);

    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.01' }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'A payment for this share is still open' });
    expect(rates).not.toHaveBeenCalled();
  });

  it('reuses a prepay Spark invoice and refuses an open bill for an old address', async () => {
    await withNip57(async () => {
      const reused = await loanSetup({
        termDays: 1,
        sparkInvoices: true,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true, sparkPubkey: WALLET_PUBKEY }],
      });
      const request: RequestInit = {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '21' }),
      };
      const first = await reused.app.request(`/messages/${CREDIT}/repayment`, request);
      const firstBody = (await first.json()) as { bills: Array<{ sparkInvoice: string }> };
      expect(firstBody.bills[0]?.sparkInvoice.startsWith('spark1')).toBe(true);
      const again = await reused.app.request(`/messages/${CREDIT}/repayment`, request);
      expect(await again.json()).toEqual(firstBody);
      expect(await reused.messages.listInvoiceAttempts(10)).toHaveLength(1);

      const conflict = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      await conflict.messages.recordInvoiceAttempt({
        ...openPartAttempt(10, 10n, 21n, new Date(conflict.clock.now)),
        lightningAddress: 'giver0@old.example',
      });
      const refused = await conflict.app.request(`/messages/${CREDIT}/repayment`, {
        ...request,
        body: JSON.stringify({ amount: '10' }),
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'A payment for this share is still open' });
      expect(await conflict.messages.listInvoiceAttempts(10)).toHaveLength(1);
    });
  });

  it('returns 409 without minting when an open prepay bill exceeds the request', async () => {
    const { app, messages, clock, fetched } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(10, 10n, 21n, new Date(clock.now)));

    const res = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '9' }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'A payment for this share is still open' });
    expect(await messages.listInvoiceAttempts(10)).toHaveLength(1);
    expect(fetched).toEqual([]);
  });

  it('settles a part and bills only the remainder on the due route', async () => {
    await withNip57(async () => {
      const { app, messages } = await readyCredit({ termDays: 2 });
      await messages.markRepaymentPartPaid({
        messageId: CREDIT,
        dayIndex: 0,
        recipientAccountId: GIVER,
        partIndex: 0,
        units: 5n,
        sats: 5,
        shareUnits: 10n,
        paidAt: new Date(now()),
      });
      const status = await app.request(`/messages/${CREDIT}/repayment`);
      expect(status.status).toBe(200);
      const body = (await status.json()) as {
        repayments: { dayIndex: number; paidSats: number; dueSats: number; status: string }[];
        next: { sats: number };
      };
      expect(body.repayments[0]).toMatchObject({ paidSats: 5, dueSats: 5, status: 'due' });
      expect(body.next.sats).toBe(5);
      const due = await app.request(`/messages/${CREDIT}/repayment/due`, {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      });
      expect(due.status).toBe(200);
      const dueBody = (await due.json()) as { bills: { amountSats: number }[] };
      expect(dueBody.bills[0]?.amountSats).toBe(5);
      expect(
        (await messages.listInvoiceAttempts(10)).find((attempt) =>
          attempt.description?.startsWith('repayp:0:'),
        )?.description,
      ).toBe(repaymentPartDescription(0, GIVER, 1, 5n, 10n));
    });
  });

  it('does not reuse an expired paid part index after its recipient was merged', async () => {
    await withNip57(async () => {
      const { app, messages, clock } = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      const paymentHash = 'ab'.repeat(32);
      const issuedAt = new Date(clock.now - 30 * 86_400_000);
      const paidAt = new Date(issuedAt.getTime() + 30_000);
      const expiresAt = bolt11ExpiresAtMs(BOLT11, issuedAt.getTime());
      expect(paidAt.getTime()).toBeLessThan(expiresAt);
      expect(expiresAt).toBeLessThan(clock.now);
      const paidBeforeMerge = {
        ...openPartAttempt(5, 5n, 21n, issuedAt),
        authorAccountId: NO_WALLET,
        paymentHash,
        description: repaymentPartDescription(0, NO_WALLET, 0, 5n, 21n),
      };
      const afterMerge = { ...paidBeforeMerge, authorAccountId: WALLET_GIVER };
      await messages.recordInvoiceAttempt(afterMerge);

      const issuedAfterMerge = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${AUTHOR}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ amount: '10' }),
      });

      expect(issuedAfterMerge.status).toBe(200);
      expect(
        (await messages.listInvoiceAttemptsForMessage(CREDIT)).find(
          (attempt) => attempt.id !== afterMerge.id,
        )?.description,
      ).toBe(repaymentPartDescription(0, WALLET_GIVER, 1, 10n, 21n));
      await expect(
        messages.settleRepaymentPayment(paymentHash, 'late-merged-receipt', paidAt, {
          kind: 'part',
          messageId: CREDIT,
          dayIndex: 0,
          recipientAccountId: WALLET_GIVER,
          partIndex: 0,
          units: 5n,
          sats: 5,
          shareUnits: 21n,
          paidAt,
        }),
      ).resolves.toBe(true);
      expect(await messages.listRepaymentParts(CREDIT)).toEqual([
        expect.objectContaining({
          recipientAccountId: WALLET_GIVER,
          partIndex: 0,
          units: 5n,
          sats: 5,
        }),
      ]);
    });
  });

  it('keeps canonical fiat repayment units precise above Number.MAX_SAFE_INTEGER', async () => {
    const units = 9_007_199_254_740_993n;
    const { app, messages } = await readyCredit({
      goalCurrency: 'USD',
      rate: true,
    });
    vi.spyOn(messages, 'listCreditPayers').mockResolvedValue([
      {
        accountId: GIVER,
        sats: 21,
        usd: '90071992547409.93',
        chf: null,
        eur: null,
        php: null,
      },
    ]);
    await messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      partIndex: 0,
      units,
      sats: 1,
      shareUnits: units,
      paidAt: new Date(now()),
    });

    expect(await (await app.request(`/messages/${CREDIT}/repayment`)).json()).toMatchObject({
      repayments: [
        {
          status: 'paid',
          amount: '90071992547409.93',
          paidAmount: '90071992547409.93',
        },
      ],
    });
  });

  it('shows the whole unpaid remainder in next.sats after a partial settlement', async () => {
    const { app, messages } = await readyCredit({ termDays: 2 });
    await messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      partIndex: 0,
      units: 5n,
      sats: 5,
      shareUnits: 10n,
      paidAt: new Date(now()),
    });
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(2, 2n, 10n, new Date(now())),
      payerAccountId: 'acc',
      authorAccountId: GIVER,
      description: repaymentPartDescription(0, GIVER, 1, 2n, 10n),
    });

    const body = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as {
      repayments: { dueSats: number }[];
      next: { sats: number };
    };
    expect(body.repayments[0]?.dueSats).toBe(5);
    expect(body.next.sats).toBe(5);
  });

  it('mints the remaining part of a partially settled share', async () => {
    await withNip57(async () => {
      const { app, messages, clock } = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      await messages.markRepaymentPartPaid({
        messageId: CREDIT,
        dayIndex: 0,
        recipientAccountId: WALLET_GIVER,
        partIndex: 0,
        units: 5n,
        sats: 5,
        shareUnits: 21n,
        paidAt: new Date(clock.now),
      });

      const response = await post(app, `/messages/${CREDIT}/repayment`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        pr: BOLT11,
        amountSats: 16,
        sparkInvoice: null,
      });
      const attempts = await messages.listInvoiceAttemptsForMessage(CREDIT);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.description).toBe(repaymentPartDescription(0, WALLET_GIVER, 1, 16n, 21n));
    });
  });

  it('blocks a new part while a legacy full-share bill is still payable', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 5n,
      sats: 5,
      shareUnits: 21n,
      paidAt: new Date(clock.now),
    });
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(21, 21n, 21n, new Date(clock.now)),
      description: `repay:0:${WALLET_GIVER}`,
    });
    const due = await post(app, `/messages/${CREDIT}/repayment/due`);
    expect(due.status).toBe(409);
    expect(await due.json()).toEqual({ error: 'A payment for this share is still open' });
    expect(await messages.listInvoiceAttempts(10)).toHaveLength(1);
  });

  it('shows the whole unpaid remainder while an open part waits for its giver', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: false }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(30, 30n, 100n, new Date(clock.now)));

    const response = await post(app, `/messages/${CREDIT}/repayment/due`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      bills: [],
      waiting: [
        expect.objectContaining({
          recipientAccountId: WALLET_GIVER,
          amountSats: 100,
          amount: null,
        }),
      ],
    });
  });

  it('keeps fiat sats null while partial, and marks a legacy fiat row fully paid', async () => {
    const partial = await readyCredit({ goalCurrency: 'USD', goalAmount: '0.21', rate: true });
    await partial.messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      partIndex: 0,
      units: 10n,
      sats: 9,
      shareUnits: 21n,
      paidAt: new Date(now()),
    });
    expect(await (await partial.app.request(`/messages/${CREDIT}/repayment`)).json()).toMatchObject(
      {
        repayments: [{ status: 'due', sats: null, paidSats: 9, paidAmount: '0.10' }],
      },
    );

    const legacy = await readyCredit({ goalCurrency: 'USD', goalAmount: '1.00', rate: true });
    await legacy.messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      dueSats: 50,
      paidAt: new Date(now()),
    });
    expect(await (await legacy.app.request(`/messages/${CREDIT}/repayment`)).json()).toMatchObject({
      repayments: [{ status: 'paid', amount: '1.00', paidAmount: '1.00', sats: 50 }],
    });
  });

  it('echoes the exact typed fiat prepay string and rejects surrounding whitespace', async () => {
    await withNip57(async () => {
      const { app } = await loanSetup({
        goalCurrency: 'USD',
        rate: true,
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      const send = (amount: string): Promise<Response> =>
        Promise.resolve(
          app.request(`/messages/${CREDIT}/repayment`, {
            method: 'POST',
            headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
            body: JSON.stringify({ amount }),
          }),
        );
      const typed = await send('0,10');
      expect(typed.status).toBe(200);
      expect(await typed.json()).toMatchObject({ amount: '0,10' });
      const spaced = await send(' 0.10 ');
      expect(spaced.status).toBe(400);
      expect(await spaced.json()).toEqual({ error: 'Invalid amount', code: 'invalid_amount' });
    });
  });

  it('reallocates a refused prepay share to the next receiver', async () => {
    await withNip57(async () => {
      const { app } = await loanSetup({
        termDays: 1,
        refuseUsername: 'giver0',
        givers: [
          { id: WALLET_GIVER, sats: 10, wallet: true },
          { id: NO_WALLET, sats: 10, wallet: true },
        ],
      });
      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '10' }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        amountSats: 10,
        bills: [{ recipientAccountId: NO_WALLET, amountSats: 10 }],
        waiting: [{ recipientAccountId: WALLET_GIVER, amountSats: 10 }],
      });
    });
  });

  it('spot-prices a later fiat share after an open invoice becomes waiting', async () => {
    await withNip57(async () => {
      const lnurlPay = await import('@/lib/lnurl-pay');
      const requestSpy = vi.spyOn(lnurlPay, 'requestZapInvoice');
      try {
        const { app, messages, auth, clock } = await loanSetup({
          goalCurrency: 'USD',
          goalAmount: '0.03',
          termDays: 2,
          rate: true,
          givers: [
            { id: WALLET_GIVER, sats: 2, wallet: true, fiatAmount: '0.02' },
            { id: NO_WALLET, sats: 1, wallet: true, fiatAmount: '0.01' },
          ],
        });
        await messages.recordInvoiceAttempt({
          ...openPartAttempt(17, 1n, 1n, new Date(clock.now)),
          description: repaymentDescription(0, WALLET_GIVER),
        });
        const paymentHash = 'ca'.repeat(32);
        await messages.recordInvoiceAttempt({
          ...openPartAttempt(19, 1n, 1n, new Date(clock.now)),
          paymentHash,
          description: repaymentDescription(1, WALLET_GIVER),
        });
        expect(
          await messages.claimZapPayment(paymentHash, 'blocking-legacy', new Date(clock.now)),
        ).toBe(true);
        const getAccount = auth.getAccount.bind(auth);
        let giverReads = 0;
        vi.spyOn(auth, 'getAccount').mockImplementation(async (id) => {
          const account = await getAccount(id);
          if (id !== WALLET_GIVER || account === undefined) {
            return account;
          }
          giverReads += 1;
          return giverReads < 3 ? account : { ...account, sparkPubkeyVerifiedAt: null };
        });

        const response = await app.request(`/messages/${CREDIT}/repayment`, {
          method: 'POST',
          headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
          body: JSON.stringify({ amount: '0.01' }),
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          amountSats: 10,
          bills: [{ recipientAccountId: NO_WALLET, amountSats: 10, amount: '0.01' }],
          waiting: [
            { recipientAccountId: WALLET_GIVER, amountSats: 17, amount: '0.01' },
            { recipientAccountId: WALLET_GIVER, amountSats: 19, amount: '0.01' },
          ],
        });
        expect(requestSpy).toHaveBeenCalledTimes(1);
        expect(requestSpy.mock.calls[0]?.[0]?.amountMsat).toBe(10_000);
        expect(requestSpy.mock.calls[0]?.[0]?.amountMsat).toBeGreaterThan(0);
      } finally {
        requestSpy.mockRestore();
      }
    });
  });

  it('answers 503 before an unpriced fallback share can mint a zero-sat invoice', async () => {
    const lnurlPay = await import('@/lib/lnurl-pay');
    const requestSpy = vi.spyOn(lnurlPay, 'requestZapInvoice');
    try {
      const rates = vi.fn<() => Promise<FxSpotQuote | null>>(() => Promise.resolve(null));
      const { app, messages, auth, clock } = await loanSetup({
        goalCurrency: 'USD',
        goalAmount: '0.03',
        termDays: 2,
        rates,
        givers: [
          { id: WALLET_GIVER, sats: 2, wallet: true, fiatAmount: '0.02' },
          { id: NO_WALLET, sats: 1, wallet: true, fiatAmount: '0.01' },
        ],
      });
      await messages.recordInvoiceAttempt({
        ...openPartAttempt(17, 1n, 1n, new Date(clock.now)),
        description: repaymentDescription(0, WALLET_GIVER),
      });
      const paymentHash = 'cb'.repeat(32);
      await messages.recordInvoiceAttempt({
        ...openPartAttempt(19, 1n, 1n, new Date(clock.now)),
        paymentHash,
        description: repaymentDescription(1, WALLET_GIVER),
      });
      expect(
        await messages.claimZapPayment(paymentHash, 'blocking-legacy', new Date(clock.now)),
      ).toBe(true);
      const getAccount = auth.getAccount.bind(auth);
      let giverReads = 0;
      vi.spyOn(auth, 'getAccount').mockImplementation(async (id) => {
        const account = await getAccount(id);
        if (id !== WALLET_GIVER || account === undefined) {
          return account;
        }
        giverReads += 1;
        return giverReads < 3 ? account : { ...account, sparkPubkeyVerifiedAt: null };
      });

      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '0.01' }),
      });

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Ask amount is unavailable' });
      expect(rates).toHaveBeenCalledTimes(1);
      expect(giverReads).toBe(3);
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  });

  it('rejects a replacement whose open bill exceeds the remaining prepay amount', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      refuseUsername: 'giver0',
      givers: [
        { id: WALLET_GIVER, sats: 10, wallet: true },
        { id: NO_WALLET, sats: 10, wallet: true },
      ],
    });
    const openBill = {
      ...openPartAttempt(10, 10n, 10n, new Date(clock.now)),
      authorAccountId: NO_WALLET,
      lightningAddress: 'giver1@example.test',
      description: repaymentPartDescription(0, NO_WALLET, 0, 10n, 10n),
    };
    await messages.recordInvoiceAttempt(openBill);

    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '5' }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'A payment for this share is still open' });
    expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toEqual([
      expect.objectContaining(openBill),
    ]);
  });

  it('formats fiat amounts for a prepay share moved to waiting', async () => {
    await withNip57(async () => {
      const { app } = await loanSetup({
        goalCurrency: 'USD',
        goalAmount: '0.20',
        rate: true,
        termDays: 1,
        refuseUsername: 'giver0',
        givers: [
          { id: WALLET_GIVER, sats: 10, wallet: true, fiatAmount: '0.10' },
          { id: NO_WALLET, sats: 10, wallet: true, fiatAmount: '0.10' },
        ],
      });
      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '0.10' }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        amountSats: 100,
        amount: '0.10',
        bills: [{ recipientAccountId: NO_WALLET, amountSats: 100, amount: '0.10' }],
        waiting: [{ recipientAccountId: WALLET_GIVER, amountSats: 100, amount: '0.10' }],
      });
    });
  });

  it('keeps earlier bills fixed when a later share of the same giver refuses', async () => {
    await withNip57(async () => {
      const { app, messages } = await loanSetup({
        termDays: 2,
        refuseUsername: 'giver0',
        refuseUsernameAfter: 1,
        givers: [
          { id: WALLET_GIVER, sats: 20, wallet: true },
          { id: NO_WALLET, sats: 20, wallet: true },
        ],
      });
      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '40' }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        amountSats: number;
        bills: Array<{ dayIndex: number; recipientAccountId: string; amountSats: number }>;
        waiting: Array<{ dayIndex: number; recipientAccountId: string; amountSats: number }>;
      };
      expect(body.amountSats).toBe(30);
      expect(body.bills).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dayIndex: 0,
            recipientAccountId: WALLET_GIVER,
            amountSats: 10,
          }),
          expect.objectContaining({ dayIndex: 0, recipientAccountId: NO_WALLET, amountSats: 10 }),
          expect.objectContaining({ dayIndex: 1, recipientAccountId: NO_WALLET, amountSats: 10 }),
        ]),
      );
      expect(body.waiting).toEqual([
        expect.objectContaining({ dayIndex: 1, recipientAccountId: WALLET_GIVER, amountSats: 10 }),
      ]);
      expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(3);
    });
  });

  it('returns only completed bills when refusal reallocation would exceed sixty bills', async () => {
    await withNip57(async () => {
      const laterGivers: Giver[] = Array.from({ length: REPAYMENT_BILLS_MAX }, () => ({
        id: crypto.randomUUID(),
        sats: 1,
        wallet: true,
      }));
      const { app, messages } = await loanSetup({
        termDays: 1,
        refuseUsername: 'giver1',
        givers: [
          { id: WALLET_GIVER, sats: 61, wallet: true },
          { id: NO_WALLET, sats: 60, wallet: true },
          ...laterGivers,
        ],
      });

      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '121' }),
      });
      const body = (await response.json()) as {
        amountSats: number;
        bills: Array<{ recipientAccountId: string; amountSats: number }>;
        waiting: Array<{ recipientAccountId: string }>;
      };

      expect(response.status).toBe(200);
      expect(body.amountSats).toBe(61);
      expect(body.bills[0]).toMatchObject({
        recipientAccountId: WALLET_GIVER,
        amountSats: 61,
      });
      expect(body.bills).toHaveLength(1);
      expect(body.waiting).toEqual([expect.objectContaining({ recipientAccountId: NO_WALLET })]);
      expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(1);
    });
  });

  it('returns the close-route authorization, storage, and funded debt errors', async () => {
    const rules = await readyCredit({ fundedAt: null, rules: false });
    const forbidden = await rules.app.request(`/messages/${CREDIT}/repayment/close`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });
    expect(forbidden.status).toBe(409);
    expect(await forbidden.json()).toMatchObject({ error: 'missing_requirements' });

    const vanishedBeforeLock = await readyCredit({ fundedAt: null });
    const liveRow = await vanishedBeforeLock.messages.getById(CREDIT);
    vi.spyOn(vanishedBeforeLock.messages, 'getById')
      .mockResolvedValueOnce(liveRow)
      .mockResolvedValueOnce(undefined);
    const vanished = await vanishedBeforeLock.app.request(`/messages/${CREDIT}/repayment/close`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });
    expect(vanished.status).toBe(404);

    const missing = await readyCredit({ fundedAt: null });
    vi.spyOn(missing.messages, 'closeCredit').mockResolvedValueOnce(undefined);
    const notFound = await missing.app.request(`/messages/${CREDIT}/repayment/close`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });
    expect(notFound.status).toBe(404);

    const vanishedAfterClose = await readyCredit({ fundedAt: null });
    const beforeClose = await vanishedAfterClose.messages.getById(CREDIT);
    vi.spyOn(vanishedAfterClose.messages, 'getById')
      .mockResolvedValueOnce(beforeClose)
      .mockResolvedValueOnce(beforeClose)
      .mockResolvedValueOnce(undefined);
    const vanishedAfterWrite = await vanishedAfterClose.app.request(
      `/messages/${CREDIT}/repayment/close`,
      { method: 'POST', headers: { authorization: 'Bearer acc' } },
    );
    expect(vanishedAfterWrite.status).toBe(404);

    const unavailable = await readyCredit({
      fundedAt: null,
      goalCurrency: 'USD',
      goalAmount: null,
      rate: true,
    });
    vi.spyOn(unavailable.messages, 'listCreditPayers').mockResolvedValue([]);
    const noDebt = await unavailable.app.request(`/messages/${CREDIT}/repayment/close`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });
    expect(noDebt.status).toBe(200);
    expect(await noDebt.json()).toMatchObject({ collectedAmount: '0.00' });
    expect((await unavailable.messages.getById(CREDIT))?.goalClosedAt).toBeInstanceOf(Date);

    const fundedUnavailable = await readyCredit({
      goalCurrency: 'USD',
      goalAmount: null,
      rate: true,
    });
    vi.spyOn(fundedUnavailable.messages, 'listCreditPayers').mockResolvedValue([]);
    const close = vi.spyOn(fundedUnavailable.messages, 'closeCredit');
    const refusedBeforeClose = await fundedUnavailable.app.request(
      `/messages/${CREDIT}/repayment/close`,
      {
        method: 'POST',
        headers: { authorization: 'Bearer acc' },
      },
    );
    expect(refusedBeforeClose.status).toBe(503);
    expect(await refusedBeforeClose.json()).toEqual({ error: 'Ask amount is unavailable' });
    expect(close).not.toHaveBeenCalled();
  });

  it('returns 503 when the locked post-close fiat debt is unavailable', async () => {
    const { app, messages } = await readyCredit({
      fundedAt: null,
      goalCurrency: 'USD',
      goalAmount: '0.42',
      rate: true,
    });
    const availablePayers = await messages.listCreditPayers(CREDIT);
    vi.spyOn(messages, 'listCreditPayers')
      .mockResolvedValueOnce(availablePayers)
      .mockResolvedValueOnce([
        {
          accountId: GIVER,
          sats: 21,
          usd: null,
          chf: null,
          eur: null,
          php: null,
        },
      ]);

    const response = await app.request(`/messages/${CREDIT}/repayment/close`, {
      method: 'POST',
      headers: { authorization: 'Bearer acc' },
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Ask amount is unavailable' });
  });

  it('returns the prepay request, close, pricing, and empty-plan errors', async () => {
    const base = await loanSetup({ termDays: 1 });
    expect(
      (
        await base.app.request(`/messages/${CREDIT}/repayment/prepay`, {
          method: 'POST',
          headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
          body: JSON.stringify({ amount: '1' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await base.app.request(`/messages/${CREDIT}/repayment`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ amount: '1' }),
        })
      ).status,
    ).toBe(401);
    for (const body of ['{', '[]', 'null', JSON.stringify('amount')]) {
      const invalid = await base.app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body,
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: 'Invalid amount', code: 'invalid_amount' });
    }
    const zero = await base.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0' }),
    });
    expect(zero.status).toBe(400);
    expect(
      (
        await base.app.request('/messages/66666666-6666-4666-8666-666666666666/repayment', {
          method: 'POST',
          headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
          body: JSON.stringify({ amount: '1' }),
        })
      ).status,
    ).toBe(404);

    const rules = await loanSetup({ rules: false });
    expect((await post(rules.app, `/messages/${CREDIT}/repayment`)).status).toBe(409);

    const collecting = await loanSetup({ fundedAt: null });
    vi.spyOn(collecting.messages, 'closeCredit').mockResolvedValueOnce(undefined);
    const vanished = await collecting.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '1' }),
    });
    expect(vanished.status).toBe(404);

    const collectingGoneAfterClose = await loanSetup({ fundedAt: null });
    const collectingRow = await collectingGoneAfterClose.messages.getById(CREDIT);
    vi.spyOn(collectingGoneAfterClose.messages, 'getById')
      .mockResolvedValueOnce(collectingRow)
      .mockResolvedValueOnce(collectingRow)
      .mockResolvedValueOnce(undefined);
    const goneAfterClose = await collectingGoneAfterClose.app.request(
      `/messages/${CREDIT}/repayment`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '1' }),
      },
    );
    expect(goneAfterClose.status).toBe(500);

    const malformedDebt = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: null,
      rate: true,
    });
    const unavailable = await malformedDebt.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.01' }),
    });
    expect(unavailable.status).toBe(503);

    const unpriced = await loanSetup({ goalCurrency: 'USD' });
    const noRate = await unpriced.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.01' }),
    });
    expect(noRate.status).toBe(503);
    expect(await noRate.json()).toEqual({ error: 'Ask amount is unavailable' });

    const brokenRate = await loanSetup({
      goalCurrency: 'USD',
      rates: async () => {
        throw new Error('rate unavailable');
      },
    });
    const failedRate = await brokenRate.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.01' }),
    });
    expect(failedRate.status).toBe(503);
    expect(await failedRate.json()).toEqual({ error: 'Ask amount is unavailable' });

    for (const amount of [1, '0']) {
      const invalidFiat = await unpriced.app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount }),
      });
      expect(invalidFiat.status).toBe(400);
    }

    const waiting = await loanSetup({
      termDays: 1,
      givers: [{ id: NO_WALLET, sats: 21, wallet: false }],
    });
    const nothing = await waiting.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '1' }),
    });
    expect(nothing.status).toBe(400);
    expect(await nothing.json()).toEqual({ error: 'Nothing is due' });
  });

  it('caps a prepayment that would need more than sixty bills', async () => {
    const { app, messages } = await loanSetup({
      termDays: REPAYMENT_BILLS_MAX + 1,
      givers: [{ id: WALLET_GIVER, sats: REPAYMENT_BILLS_MAX + 1, wallet: true }],
    });
    expect(await (await loans(app)).json()).toMatchObject({
      loans: [{ maxSats: REPAYMENT_BILLS_MAX, maxAmount: null }],
    });
    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: String(REPAYMENT_BILLS_MAX + 1) }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Too many shares for one payment',
      code: 'too_many_shares',
      maxSats: REPAYMENT_BILLS_MAX,
      maxAmount: null,
    });
    expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toEqual([]);

    const fiat = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '1.22',
      fundedAt: null,
      rates: async () => spot({ USD: '300000.00' }),
      termDays: REPAYMENT_BILLS_MAX + 1,
      givers: [
        {
          id: WALLET_GIVER,
          sats: REPAYMENT_BILLS_MAX + 1,
          wallet: true,
          fiatAmount: '0.61',
        },
      ],
    });
    expect(await (await loans(fiat.app)).json()).toMatchObject({
      loans: [{ maxSats: REPAYMENT_BILLS_MAX * 3, maxAmount: '0.60' }],
    });
    const fiatResponse = await fiat.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.61' }),
    });
    expect(fiatResponse.status).toBe(400);
    expect(await fiatResponse.json()).toEqual({
      error: 'Too many shares for one payment',
      code: 'too_many_shares',
      maxSats: REPAYMENT_BILLS_MAX * 3,
      maxAmount: '0.60',
    });
    expect(await fiat.messages.listInvoiceAttemptsForMessage(CREDIT)).toEqual([]);
  });

  it('answers 503 when a capped fiat prepayment has no spot price', async () => {
    const { app, messages } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '1.22',
      fundedAt: null,
      termDays: REPAYMENT_BILLS_MAX + 1,
      givers: [
        {
          id: WALLET_GIVER,
          sats: REPAYMENT_BILLS_MAX + 1,
          wallet: true,
          fiatAmount: '0.61',
        },
      ],
    });

    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.61' }),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Ask amount is unavailable' });
    expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toEqual([]);
  });

  it('rejects legacy and repriced open bills during prepayment', async () => {
    const legacy = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await legacy.messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 5n,
      sats: 5,
      shareUnits: 21n,
      paidAt: new Date(legacy.clock.now),
    });
    await legacy.messages.recordInvoiceAttempt({
      ...openPartAttempt(21, 21n, 21n, new Date(legacy.clock.now)),
      description: `repay:0:${WALLET_GIVER}`,
    });
    const blocked = await legacy.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '10' }),
    });
    expect(blocked.status).toBe(409);

    const repriced = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await repriced.messages.recordInvoiceAttempt(
      openPartAttempt(20, 10n, 21n, new Date(repriced.clock.now)),
    );
    const tooLarge = await repriced.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '10' }),
    });
    expect(tooLarge.status).toBe(409);
    expect(await tooLarge.json()).toEqual({ error: 'A payment for this share is still open' });
  });

  it('reuses a fiat part by its reserved cents after the exchange rate moves', async () => {
    const rates = { usd: '50000.00' };
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '1.00',
      termDays: 1,
      rates: async () => spot({ USD: rates.usd }),
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true, fiatAmount: '1.00' }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(200, 10n, 100n, new Date(clock.now)));
    rates.usd = '100000.00';

    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.10' }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      amountSats: 200,
      amount: '0.10',
      bills: [
        expect.objectContaining({
          recipientAccountId: WALLET_GIVER,
          amountSats: 200,
          amount: '0.10',
        }),
      ],
      waiting: [],
    });
    expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(1);
  });

  it('adds stored invoice sats to the spot price of only the unreserved remainder', async () => {
    const rates = { usd: '50000.00' };
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '1.00',
      termDays: 2,
      fundedAt: new Date(Date.UTC(2027, 1, 28, 12)),
      rates: async () => spot({ USD: rates.usd }),
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true, fiatAmount: '1.00' }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(200, 10n, 50n, new Date(clock.now)));
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(200, 10n, 50n, new Date(clock.now)),
      description: repaymentPartDescription(1, WALLET_GIVER, 0, 10n, 50n),
    });
    rates.usd = '100000.00';

    const loan = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(loan).toMatchObject({
      totalSats: 1200,
      maxSats: 1200,
      due: { payableSats: 600 },
      next: { sats: 600 },
    });

    const status = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as {
      next: { sats: number };
      repayments: Array<{ dayIndex: number; dueSats: number | null }>;
    };
    expect(status.next.sats).toBe(600);
    expect(status.repayments.find((line) => line.dayIndex === 0)?.dueSats).toBe(600);
  });

  it('reuses a fully reserved fiat invoice when the spot is unavailable', async () => {
    const rates = vi.fn<() => Promise<FxSpotQuote>>(() => Promise.reject(new Error('spot down')));
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '0.21',
      termDays: 1,
      rates,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true, fiatAmount: '0.21' }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(37, 21n, 21n, new Date(clock.now)));

    const status = await app.request(`/messages/${CREDIT}/repayment`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      next: { sats: 37 },
      repayments: [{ dueSats: 37 }],
    });
    const listed = await loans(app);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      loans: [{ totalSats: 37, maxSats: 37, due: { payableSats: 37 } }],
    });

    const response = await post(app, `/messages/${CREDIT}/repayment`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ amountSats: 37 });
    expect(rates).not.toHaveBeenCalled();
  });

  it('reuses a due fiat invoice without pricing an uninvoiced future share', async () => {
    const rates = vi.fn<() => Promise<FxSpotQuote | null>>(() => Promise.resolve(null));
    const { app, messages, clock } = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '0.20',
      termDays: 2,
      now: Date.UTC(2027, 1, 28, 12),
      rates,
      givers: [{ id: WALLET_GIVER, sats: 20, wallet: true, fiatAmount: '0.20' }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(37, 10n, 10n, new Date(clock.now)));

    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '0.10' }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      amountSats: 37,
      amount: '0.10',
      bills: [expect.objectContaining({ dayIndex: 0, amountSats: 37, amount: '0.10', pr: BOLT11 })],
      waiting: [],
    });
    expect(rates).not.toHaveBeenCalled();
  });

  it('keeps open fiat invoice sats fixed in every repayment maximum', async () => {
    await withNip57(async () => {
      const rates = { usd: '50000.00' };
      const { app, messages, clock } = await loanSetup({
        goalCurrency: 'USD',
        goalAmount: '1.00',
        termDays: 1,
        rates: async () => spot({ USD: rates.usd }),
        givers: [{ id: WALLET_GIVER, sats: 100, wallet: true, fiatAmount: '1.00' }],
      });
      await messages.recordInvoiceAttempt(openPartAttempt(200, 10n, 100n, new Date(clock.now)));
      rates.usd = '100000.00';

      expect(await (await loans(app)).json()).toMatchObject({
        loans: [{ maxSats: 1100, maxAmount: '1.00' }],
      });
      const tooHigh = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '1.01' }),
      });
      expect(tooHigh.status).toBe(400);
      expect(await tooHigh.json()).toMatchObject({
        code: 'amount_too_high',
        maxSats: 1100,
        maxAmount: '1.00',
      });

      const maximum = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '1.00' }),
      });
      expect(maximum.status).toBe(200);
      expect(await maximum.json()).toMatchObject({
        amountSats: 1100,
        amount: '1.00',
        bills: [{ amountSats: 200 }, { amountSats: 900 }],
      });
    });
  });

  it('rejects inconsistent open part reservations under the message lock', async () => {
    const wrongShare = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    await wrongShare.messages.recordInvoiceAttempt(
      openPartAttempt(30, 30n, 99n, new Date(wrongShare.clock.now)),
    );
    const wrongShareResponse = await wrongShare.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '30' }),
    });
    expect(wrongShareResponse.status).toBe(409);

    const duplicateKey = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    await duplicateKey.messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 20n,
      sats: 20,
      shareUnits: 100n,
      paidAt: new Date(duplicateKey.clock.now),
    });
    await duplicateKey.messages.recordInvoiceAttempt(
      openPartAttempt(20, 20n, 100n, new Date(duplicateKey.clock.now)),
    );
    const duplicateResponse = await duplicateKey.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '10' }),
    });
    expect(duplicateResponse.status).toBe(409);

    const staleLegacy = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    const staleLegacyLock = staleLegacy.messages.withMessageLock.bind(staleLegacy.messages);
    vi.spyOn(staleLegacy.messages, 'withMessageLock').mockImplementation((messageId, run) =>
      staleLegacyLock(messageId, async (locked) => {
        await locked.recordInvoiceAttempt(
          openPartAttempt(30, 30n, 100n, new Date(staleLegacy.clock.now)),
        );
        return run(locked);
      }),
    );
    const staleLegacyResponse = await post(staleLegacy.app, `/messages/${CREDIT}/repayment/due`);
    expect(staleLegacyResponse.status).toBe(200);

    const stalePaid = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    vi.spyOn(stalePaid.messages, 'listRepaymentParts')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          messageId: CREDIT,
          dayIndex: 0,
          recipientAccountId: WALLET_GIVER,
          partIndex: 0,
          units: 20n,
          sats: 20,
          paidAt: new Date(stalePaid.clock.now),
        },
      ]);
    const stalePaidResponse = await post(stalePaid.app, `/messages/${CREDIT}/repayment/due`);
    expect(stalePaidResponse.status).toBe(409);

    const overReserved = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    await overReserved.messages.recordInvoiceAttempt(
      openPartAttempt(60, 60n, 100n, new Date(overReserved.clock.now)),
    );
    await overReserved.messages.closeCredit(CREDIT, new Date(overReserved.clock.now));
    const overReservedLock = overReserved.messages.withMessageLock.bind(overReserved.messages);
    vi.spyOn(overReserved.messages, 'withMessageLock').mockImplementation((messageId, run) =>
      overReservedLock(messageId, async (locked) => {
        await locked.recordInvoiceAttempt({
          ...openPartAttempt(50, 50n, 100n, new Date(overReserved.clock.now + 1)),
          description: repaymentPartDescription(0, WALLET_GIVER, 1, 50n, 100n),
        });
        return run(locked);
      }),
    );
    const overReservedResponse = await overReserved.app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '60' }),
    });
    expect(overReservedResponse.status).toBe(409);
  });

  it('rejects an underpriced BTC part instead of settling its larger stored units', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(5, 10n, 100n, new Date(clock.now)));

    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '10' }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'A payment for this share is still open' });
    expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(1);

    const due = await post(app, `/messages/${CREDIT}/repayment`);
    expect(due.status).toBe(409);
    expect(await due.json()).toEqual({ error: 'A payment for this share is still open' });
  });

  it('ignores paid, duplicate, oversized, and fully reserved open attempts', async () => {
    const paidHash = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await paidHash.messages.recordInvoiceAttempt({
      ...openPartAttempt(10, 10n, 21n, new Date(paidHash.clock.now)),
      paymentHash: 'aa'.repeat(32),
    });
    expect(
      await paidHash.messages.claimZapPayment(
        'aa'.repeat(32),
        'receipt',
        new Date(paidHash.clock.now),
      ),
    ).toBe(true);
    expect((await paidHash.app.request(`/messages/${CREDIT}/repayment`)).status).toBe(200);

    const partial = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await partial.messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 5n,
      sats: 5,
      shareUnits: 21n,
      paidAt: new Date(partial.clock.now),
    });
    await partial.messages.recordInvoiceAttempt(
      openPartAttempt(5, 5n, 21n, new Date(partial.clock.now)),
    );
    await partial.messages.recordInvoiceAttempt({
      ...openPartAttempt(30, 30n, 21n, new Date(partial.clock.now + 1)),
      id: crypto.randomUUID(),
      description: repaymentPartDescription(0, WALLET_GIVER, 1, 30n, 21n),
    });
    expect((await partial.app.request(`/messages/${CREDIT}/repayment`)).status).toBe(200);

    const full = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
    });
    await full.messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 21n,
      sats: 21,
      shareUnits: 21n,
      paidAt: new Date(full.clock.now),
    });
    await full.messages.recordInvoiceAttempt({
      ...openPartAttempt(1, 1n, 21n, new Date(full.clock.now)),
      description: repaymentPartDescription(0, WALLET_GIVER, 1, 1n, 21n),
    });
    expect((await full.app.request(`/messages/${CREDIT}/repayment`)).status).toBe(200);
  });

  it('rejects a plan whose open attempt settles before billing', async () => {
    await withNip57(async () => {
      const { app, messages, clock } = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      await messages.recordInvoiceAttempt({
        ...openPartAttempt(10, 10n, 21n, new Date(clock.now)),
        paymentHash: 'bb'.repeat(32),
      });
      vi.spyOn(messages, 'zapPaymentReceiptId')
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce('receipt');
      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '10' }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'A payment for this share is still open' });
      expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(1);
    });
  });

  it('orders a reused and a new part of the same share', async () => {
    await withNip57(async () => {
      const { app, messages, clock } = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      await messages.recordInvoiceAttempt(openPartAttempt(10, 10n, 21n, new Date(clock.now)));
      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '21' }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { bills: Array<{ amountSats: number }> };
      expect(body.bills.map((bill) => bill.amountSats)).toEqual([10, 11]);
    });
  });

  it('allocates several open share parts by part index instead of attempt age', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    await messages.recordInvoiceAttempt(openPartAttempt(30, 30n, 100n, new Date(clock.now)));
    await messages.recordInvoiceAttempt({
      ...openPartAttempt(20, 20n, 100n, new Date(clock.now + 1)),
      description: repaymentPartDescription(0, WALLET_GIVER, 1, 20n, 100n),
    });

    const response = await app.request(`/messages/${CREDIT}/repayment`, {
      method: 'POST',
      headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '30' }),
    });
    const body = (await response.json()) as { bills: Array<{ amountSats: number }> };

    expect(response.status).toBe(200);
    expect(body.bills.map((bill) => bill.amountSats)).toEqual([30]);
    expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(2);
  });

  it('rejects a stale prepay part after another reservation wins the message lock', async () => {
    await withNip57(async () => {
      const { app, messages, clock, fetched } = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
      });
      await messages.recordInvoiceAttempt(openPartAttempt(1, 1n, 100n, new Date(0)));
      await messages.closeCredit(CREDIT, new Date(clock.now));
      const withMessageLock = messages.withMessageLock.bind(messages);
      let injected = false;
      vi.spyOn(messages, 'withMessageLock').mockImplementation((messageId, run) =>
        withMessageLock(messageId, async (locked) => {
          if (!injected) {
            injected = true;
            await locked.recordInvoiceAttempt(openPartAttempt(80, 80n, 100n, new Date(clock.now)));
          }
          return run(locked);
        }),
      );

      const response = await app.request(`/messages/${CREDIT}/repayment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '50' }),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'A payment for this share is still open' });
      expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toHaveLength(2);
      expect(fetched).toEqual([]);
    });
  });

  it('recomputes every repayment allocation after a giver merge wins the message lock', async () => {
    await withNip57(async () => {
      for (const kind of ['single', 'due', 'prepay'] as const) {
        const { app, messages, clock } = await loanSetup({
          termDays: 1,
          givers: [
            { id: WALLET_GIVER, sats: 60, wallet: true },
            { id: NO_WALLET, sats: 40, wallet: true },
          ],
        });
        await messages.closeCredit(CREDIT, new Date(clock.now));
        const withMessageLock = messages.withMessageLock.bind(messages);
        let merged = false;
        vi.spyOn(messages, 'withMessageLock').mockImplementation((messageId, run) =>
          withMessageLock(messageId, async (locked) => {
            if (!merged) {
              merged = true;
              await locked.updateZapReceiptGift(`r-${WALLET_GIVER}`, {
                payerAccountId: NO_WALLET,
              });
            }
            return run(locked);
          }),
        );

        const response =
          kind === 'prepay'
            ? await app.request(`/messages/${CREDIT}/repayment`, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${AUTHOR}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ amount: '100' }),
              })
            : await post(app, `/messages/${CREDIT}/repayment${kind === 'due' ? '/due' : ''}`);

        expect(response.status).toBe(200);
        expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toEqual([
          expect.objectContaining({ authorAccountId: NO_WALLET, amountSats: 100 }),
        ]);
      }
    });
  });

  it('rechecks the current author before every locked repayment reservation', async () => {
    await withNip57(async () => {
      for (const kind of ['single', 'due', 'prepay'] as const) {
        const { app, messages, clock, fetched } = await loanSetup({
          termDays: 1,
          givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
        });
        await messages.closeCredit(CREDIT, new Date(clock.now));
        const row = await messages.getById(CREDIT);
        vi.spyOn(messages, 'getById')
          .mockResolvedValueOnce(row)
          .mockResolvedValue({ ...(row as NonNullable<typeof row>), accountId: 'survivor' });

        const response =
          kind === 'prepay'
            ? await app.request(`/messages/${CREDIT}/repayment`, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${AUTHOR}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ amount: '21' }),
              })
            : await post(app, `/messages/${CREDIT}/repayment${kind === 'due' ? '/due' : ''}`);

        expect(response.status).toBe(404);
        expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toEqual([]);
        expect(fetched).toEqual([]);
      }
    });
  });

  it('rechecks every live repayable field under the reservation lock', async () => {
    for (const patch of [
      { deletedAt: new Date(1) },
      { goalRepayable: null },
      { goalTermDays: null },
      { goalFundedAt: null },
    ]) {
      const { app, messages, clock, fetched } = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      await messages.closeCredit(CREDIT, new Date(clock.now));
      const row = await messages.getById(CREDIT);
      vi.spyOn(messages, 'getById')
        .mockResolvedValueOnce(row)
        .mockResolvedValue({
          ...(row as NonNullable<typeof row>),
          ...patch,
        } as NonNullable<typeof row>);

      const response = await post(app, `/messages/${CREDIT}/repayment`);

      expect(response.status).toBe(404);
      expect(await messages.listInvoiceAttemptsForMessage(CREDIT)).toEqual([]);
      expect(fetched).toEqual([]);
    }
  });

  it('rechecks legacy, duplicate, and excessive settlements while billing', async () => {
    await withNip57(async () => {
      const legacy = await loanSetup({
        termDays: 1,
        givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
      });
      vi.spyOn(legacy.messages, 'listRepayments')
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            dayIndex: 1,
            recipientAccountId: WALLET_GIVER,
            dueSats: 21,
            paidAt: new Date(legacy.clock.now),
          },
          {
            dayIndex: 0,
            recipientAccountId: NO_WALLET,
            dueSats: 21,
            paidAt: new Date(legacy.clock.now),
          },
          {
            dayIndex: 0,
            recipientAccountId: WALLET_GIVER,
            dueSats: 21,
            paidAt: new Date(legacy.clock.now),
          },
        ]);
      expect((await post(legacy.app, `/messages/${CREDIT}/repayment/due`)).status).toBe(409);

      const paidAt = new Date(MONDAY);
      const paid = {
        messageId: CREDIT,
        dayIndex: 0,
        recipientAccountId: WALLET_GIVER,
        partIndex: 0,
        units: 5n,
        sats: 5,
        paidAt,
      };
      for (const second of [
        { ...paid, partIndex: 1, units: 16n, sats: 16 },
        { ...paid, partIndex: 2, units: 10n, sats: 10 },
      ]) {
        const setup = await loanSetup({
          termDays: 1,
          givers: [{ id: WALLET_GIVER, sats: 21, wallet: true }],
        });
        vi.spyOn(setup.messages, 'listRepaymentParts')
          .mockResolvedValueOnce([paid])
          .mockResolvedValueOnce([paid, second]);
        const response = await post(setup.app, `/messages/${CREDIT}/repayment/due`);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({
          error: 'A payment for this share is still open',
        });
      }
    });
  });

  it('lists the member loans with what is due now', async () => {
    const { app, messages } = await loanSetup();
    await messages.create({
      id: SECOND_CREDIT,
      accountId: AUTHOR,
      name: 'Ada',
      text: 'second loan',
      createdAt: new Date(Date.UTC(2027, 1, 26)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ff'.repeat(32),
      sats: 0,
      goalSats: 1000,
      goalRepayable: true,
      goalTermDays: 10,
      goalFundedAt: null,
    });
    await messages.create({
      id: '77777777-7777-4777-8777-777777777777',
      accountId: AUTHOR,
      name: 'Ada',
      text: 'a gift ask',
      createdAt: new Date(Date.UTC(2027, 1, 27)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 1000,
    });
    await messages.create({
      id: '88888888-8888-4888-8888-888888888888',
      accountId: AUTHOR,
      name: 'Ada',
      text: 'a hidden loan',
      createdAt: new Date(Date.UTC(2027, 1, 28)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 1000,
      goalRepayable: true,
      goalTermDays: 10,
    });
    await messages.markDeleted('88888888-8888-4888-8888-888888888888', new Date(MONDAY), AUTHOR);
    await messages.create({
      id: '99999999-9999-4999-8999-999999999999',
      accountId: AUTHOR,
      name: 'Ada',
      text: 'a reply',
      createdAt: new Date(Date.UTC(2027, 1, 28)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: CREDIT,
    });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      dueSats: 150,
      paidAt: new Date(MONDAY),
    });
    await messages.recordZapReceipt('r-anon-second', SECOND_CREDIT, 7, null);
    expect((await app.request('/me/loans')).status).toBe(401);
    const res = await loans(app);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sundayRest: boolean; loans: Record<string, unknown>[] };
    expect(body.sundayRest).toBe(false);
    expect(body.loans.map((loan) => loan['messageId'])).toEqual([SECOND_CREDIT, CREDIT]);
    expect(body.loans[0]).toMatchObject({
      text: 'second loan',
      goalSats: 1000,
      sats: 7,
      goalCurrency: 'BTC',
      goalAmount: '1000',
      termDays: 10,
      fundedAt: null,
      closedAt: null,
      daysDue: 0,
      daysPaid: 0,
      repaidSats: 0,
      totalSats: 0,
      maxSats: 0,
      maxAmount: null,
      due: {
        payableSats: 0,
        payableAmount: null,
        payablePeople: 0,
        waitingSats: 0,
        waitingAmount: null,
        waitingPeople: 0,
        waitingShares: 0,
        behindDays: 0,
        lastPayment: false,
      },
      next: null,
    });
    const stored = await messages.getById(CREDIT);
    expect(body.loans[1]).toEqual({
      messageId: CREDIT,
      text: 'x'.repeat(160),
      createdAt: '2027-02-21T00:00:00.000Z',
      goalSats: 800,
      sats: 800,
      goalCurrency: 'BTC',
      goalAmount: '800',
      goalAmountUsd: null,
      goalAmountChf: null,
      goalAmountEur: null,
      goalAmountPhp: null,
      amountUsd: stored?.amountUsd ?? null,
      amountChf: stored?.amountChf ?? null,
      amountEur: stored?.amountEur ?? null,
      amountPhp: stored?.amountPhp ?? null,
      termDays: 2,
      fundedAt: '2027-02-27T12:00:00.000Z',
      closedAt: null,
      daysDue: 2,
      daysPaid: 1,
      repaidSats: 150,
      totalSats: 800,
      maxSats: 150,
      maxAmount: null,
      due: {
        payableSats: 150,
        payableAmount: null,
        payablePeople: 1,
        waitingSats: 500,
        waitingAmount: null,
        waitingPeople: 1,
        waitingShares: 2,
        // Day 0 is short only of the share that waits for a giver without a wallet.
        behindDays: 0,
        lastPayment: false,
      },
      next: null,
    });
  });

  it('lists a stored credit close timestamp', async () => {
    const { app, messages } = await loanSetup();
    const at = new Date(MONDAY);
    expect(await messages.closeCredit(CREDIT, at)).toBeDefined();
    const body = (await (await loans(app)).json()) as {
      loans: Array<{ closedAt: string | null }>;
    };
    expect(body.loans[0]?.closedAt).toBe(at.toISOString());
  });

  it('builds each member loan from one repayment-parts snapshot', async () => {
    const { app, messages, clock } = await loanSetup({
      termDays: 1,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    const partReads = vi
      .spyOn(messages, 'listRepaymentParts')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          messageId: CREDIT,
          dayIndex: 0,
          recipientAccountId: WALLET_GIVER,
          partIndex: 0,
          units: 40n,
          sats: 40,
          paidAt: new Date(clock.now),
        },
      ]);

    const body = (await (await loans(app)).json()) as {
      loans: Array<{ goalSats: number; repaidSats: number; totalSats: number }>;
    };

    expect(partReads).toHaveBeenCalledTimes(1);
    expect(body.loans[0]).toMatchObject({
      goalSats: 100,
      repaidSats: 0,
      totalSats: 100,
    });
    expect(body.loans[0]!.totalSats).toBeLessThanOrEqual(body.loans[0]!.goalSats);
  });

  it('shows the next day, the last payment, and drops a repaid loan', async () => {
    const both = [
      { id: WALLET_GIVER, sats: 300, wallet: true },
      { id: NO_WALLET, sats: 500, wallet: true },
    ];
    const { app, messages, clock } = await loanSetup({
      givers: both,
      fundedAt: new Date(Date.UTC(2027, 1, 28, 12)),
    });
    const first = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(first).toMatchObject({
      daysDue: 1,
      due: { payableSats: 400, payablePeople: 2, behindDays: 0, lastPayment: false },
      next: { dueOn: '2027-03-02', sats: 400, amount: null },
    });
    for (const giver of [
      { id: NO_WALLET, sats: 250 },
      { id: WALLET_GIVER, sats: 150 },
    ]) {
      await messages.markRepaymentPaid({
        messageId: CREDIT,
        dayIndex: 0,
        recipientAccountId: giver.id,
        dueSats: giver.sats,
        paidAt: new Date(MONDAY),
      });
    }
    clock.now = Date.UTC(2027, 2, 2, 12);
    const last = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(last).toMatchObject({
      daysDue: 2,
      daysPaid: 1,
      repaidSats: 400,
      totalSats: 800,
      due: { payableSats: 400, behindDays: 0, lastPayment: true },
      next: null,
    });
    for (const giver of [
      { id: NO_WALLET, sats: 250 },
      { id: WALLET_GIVER, sats: 150 },
    ]) {
      await messages.markRepaymentPaid({
        messageId: CREDIT,
        dayIndex: 1,
        recipientAccountId: giver.id,
        dueSats: giver.sats,
        paidAt: new Date(clock.now),
      });
    }
    expect(await (await loans(app)).json()).toEqual({
      sundayRest: false,
      loans: [],
      lenderWaiting: { shares: 0, loans: 0, sats: 0 },
    });
  });

  it('counts the days behind after the term has ended', async () => {
    const { app } = await loanSetup({ now: Date.UTC(2027, 2, 8, 12) });
    const loan = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(loan).toMatchObject({ daysDue: 2, due: { behindDays: 2 } });
  });

  it('gives fiat amounts and leaves sats null without a spot', async () => {
    const unpriced = await loanSetup({ goalCurrency: 'USD' });
    const loan = (
      (await (await loans(unpriced.app)).json()) as { loans: Record<string, unknown>[] }
    ).loans[0];
    expect(loan).toMatchObject({
      goalCurrency: 'USD',
      goalAmount: '8.00',
      totalSats: null,
      due: {
        payableSats: null,
        payableAmount: '3.00',
        waitingSats: null,
        waitingAmount: '5.00',
      },
      next: null,
    });
    const priced = await loanSetup({ goalCurrency: 'USD', rate: true, fundedAt: null });
    const open = ((await (await loans(priced.app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(open).toMatchObject({
      totalSats: 8000,
      maxSats: 3000,
      maxAmount: '3.00',
      due: { payableSats: 0, payableAmount: '0.00', waitingAmount: '0.00' },
    });
  });

  it('prices a PHP loan from the spot when outbound gifts store only USD', async () => {
    const setup = await loanSetup({ goalCurrency: 'PHP' });
    const app = createApp({
      authStore: setup.auth,
      messageStore: setup.messages,
      giftStore: new InMemoryGiftStore([
        {
          paidAt: new Date('2026-11-12T12:00:00.000Z'),
          amountSats: 1000,
          amountUsd: '1.00',
          recipientWosUser: 'ada',
          kind: 'daily',
        },
      ]),
      fxSpotStore: new InMemoryFxSpotStore(spot({ USD: '100000', PHP: '5000000' })),
      now: () => setup.clock.now,
      env: {},
    });

    const response = await loans(app);
    expect(response.status).toBe(200);
    const loan = ((await response.json()) as { loans: Array<Record<string, unknown>> }).loans[0];
    expect(loan).toMatchObject({ goalCurrency: 'PHP', totalSats: 160 });
    const totalSats = loan?.['totalSats'];
    const maxSats = loan?.['maxSats'];
    expect(typeof totalSats === 'number' && Number.isInteger(totalSats)).toBe(true);
    expect(typeof maxSats === 'number' && Number.isInteger(maxSats)).toBe(true);
  });

  it('uses exact collected payer cents for a collecting fiat loan maximum', async () => {
    const collecting = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: '8.00',
      rate: true,
      fundedAt: null,
      givers: [
        { id: WALLET_GIVER, sats: 300, wallet: true, fiatAmount: '1.00' },
        { id: NO_WALLET, sats: 500, wallet: true, fiatAmount: null },
      ],
    });
    const loan = (
      (await (await loans(collecting.app)).json()) as {
        loans: Record<string, unknown>[];
      }
    ).loans[0];
    expect(loan).toMatchObject({
      totalSats: 1000,
      maxSats: 1000,
      maxAmount: '1.00',
    });
  });

  it('computes a collecting fiat loan from gift snapshots without a legacy goal amount', async () => {
    const collecting = await loanSetup({
      goalCurrency: 'USD',
      goalAmount: null,
      rate: true,
      fundedAt: null,
      givers: [{ id: WALLET_GIVER, sats: 300, wallet: true, fiatAmount: '1.00' }],
    });

    const response = await loans(collecting.app);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      loans: [{ totalSats: 1000, maxSats: 1000, maxAmount: '1.00' }],
    });
  });

  it('adds exact part sats to repaidSats and refuses a later legacy row', async () => {
    const { app, messages } = await loanSetup();
    await messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 50n,
      sats: 50,
      shareUnits: 150n,
      paidAt: new Date(MONDAY),
    });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      dueSats: 150,
      paidAt: new Date(MONDAY),
    });
    const loan = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(loan).toMatchObject({ repaidSats: 50, totalSats: 800 });
  });

  it('mirrors Sunday rest and answers 503 when a loan cannot be computed', async () => {
    const sunday = await loanSetup({ now: SUNDAY });
    const rest = (await (await loans(sunday.app, { 'Time-Zone': 'UTC' })).json()) as {
      sundayRest: boolean;
    };
    expect(rest.sundayRest).toBe(true);
    const broken = await loanSetup({ goalCurrency: 'USD', goalAmount: null });
    const res = await loans(broken.app);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Ask amount is unavailable' });
    const failing = await loanSetup();
    vi.spyOn(failing.messages, 'listAuthoredMessages').mockRejectedValue(new Error('db down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const res = await loans(failing.app);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
      expect(String(warn.mock.calls[0]?.[0])).toContain('me.loans.failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('lists an open loan without a session and agrees with the public ledger', async () => {
    const fundedAt = new Date(Date.UTC(2027, 1, 27, 12));
    const openId = 'abababab-abab-4bab-8bab-abababababab';
    const { app, messages } = await loanSetup({
      fundedAt: null,
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
    });
    await addFundedLoan(messages, {
      id: openId,
      sats: 100,
      fundedAt,
      termDays: 2,
      accountId: AUTHOR,
      name: 'Old snapshot',
      goalCurrency: null,
      goalAmount: null,
      fiatAmount: null,
    });
    const response = await openLoans(app, { authorization: 'Bearer not-a-session' });
    expect(response.status).toBe(200);
    const listed = (await response.json()) as OpenLoan[];
    expect(listed).toEqual([
      {
        messageId: openId,
        accountId: AUTHOR,
        name: 'Ada',
        currency: 'BTC',
        outstanding: 100,
        overdue: true,
      },
    ]);
    expect(Object.keys(listed[0] as OpenLoan).sort()).toEqual([
      'accountId',
      'currency',
      'messageId',
      'name',
      'outstanding',
      'overdue',
    ]);
    expect((await messages.getById(openId))?.name).toBe('Old snapshot');
    const ledger = (await (await app.request(`/messages/${openId}/repayment`)).json()) as {
      currency: string;
      repayments: {
        amount: string | null;
        paidAmount: string | null;
        sats: number | null;
        paidSats: number;
      }[];
    };
    expect(ledger.currency).toBe('BTC');
    expect(listed[0]?.outstanding).toBe(outstandingFromLedger(ledger));
    const again = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(again).toEqual(listed);
  });

  it('omits collecting, deleted, repaid, and non-loan notes', async () => {
    const fundedAt = new Date(Date.UTC(2027, 1, 27, 12));
    const openId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
    const paidId = 'dededede-dede-4ede-8ede-dededededede';
    const deletedId = 'efefefef-efef-4fef-8fef-efefefefefef';
    const { app, messages } = await loanSetup({
      fundedAt: null,
      givers: [{ id: WALLET_GIVER, sats: 40, wallet: true }],
    });
    const funded = {
      sats: 40,
      fundedAt,
      termDays: 1,
      accountId: AUTHOR,
      name: 'Ada',
      goalCurrency: null,
      goalAmount: null,
      fiatAmount: null,
    };
    await addFundedLoan(messages, { ...funded, id: openId });
    await addFundedLoan(messages, { ...funded, id: paidId });
    await addFundedLoan(messages, { ...funded, id: deletedId });
    await messages.markRepaymentPaid({
      messageId: paidId,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      dueSats: 40,
      paidAt: new Date(MONDAY),
    });
    expect(await messages.markDeleted(deletedId, new Date(MONDAY), AUTHOR)).toBe(true);
    await messages.create({
      id: 'plain-note',
      accountId: AUTHOR,
      name: 'Ada',
      text: 'hello',
      createdAt: new Date(MONDAY),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.create({
      id: 'no-term',
      accountId: AUTHOR,
      name: 'Ada',
      text: 'ask',
      createdAt: new Date(MONDAY),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 40,
      goalRepayable: true,
      goalFundedAt: fundedAt,
    });
    await messages.create({
      id: 'reply-parent',
      accountId: AUTHOR,
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(MONDAY),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.create({
      id: 'reply-note',
      accountId: AUTHOR,
      name: 'Ada',
      text: 'reply',
      createdAt: new Date(MONDAY),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'reply-parent',
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: fundedAt,
      goalSats: 40,
    });
    const listed = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(listed.map((row) => row.messageId)).toEqual([openId]);
    expect(listed[0]?.overdue).toBe(true);
    expect(listed[0]?.outstanding).toBe(40);
  });

  it('is not overdue when the only unpaid share is due today', async () => {
    const { app, messages } = await loanSetup({
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
      termDays: 2,
      fundedAt: new Date(Date.UTC(2027, 1, 27, 12)),
    });
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      dueSats: 50,
      paidAt: new Date(MONDAY),
    });
    const listed = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(listed).toEqual([
      {
        messageId: CREDIT,
        accountId: AUTHOR,
        name: 'Ada',
        currency: 'BTC',
        outstanding: 50,
        overdue: false,
      },
    ]);
  });

  // The day after the fill, 2026-11-10, is before the earliest start: day 0 is 2026-11-28.
  it('keeps a loan funded 2026-11-09 off the overdue list until 2026-11-29', async () => {
    const earlyId = '12121212-1212-4121-8121-121212121212';
    const { app, clock } = await loanSetup({
      messageId: earlyId,
      givers: [{ id: WALLET_GIVER, sats: 80, wallet: true }],
      termDays: 1,
      fundedAt: new Date('2026-11-09T14:12:13.130Z'),
      now: Date.UTC(2026, 10, 28, 12),
    });
    const onStart = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(onStart).toEqual([
      {
        messageId: earlyId,
        accountId: AUTHOR,
        name: 'Ada',
        currency: 'BTC',
        outstanding: 80,
        overdue: false,
      },
    ]);
    clock.now = Date.UTC(2026, 10, 29, 12);
    const nextDay = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(nextDay[0]?.overdue).toBe(true);
    expect(nextDay[0]?.outstanding).toBe(80);
  });

  it('does not list a loan as overdue on 2026-11-27 or 2026-11-28 for days the outage blocked', async () => {
    // Filled 2026-11-15: day 0 is 2026-11-28, the earliest start, and day 1 is
    // 2026-11-29; it is overdue only from 2026-11-29.
    const restartId = '13131313-1313-4131-8131-131313131313';
    const { app, clock } = await loanSetup({
      messageId: restartId,
      givers: [{ id: WALLET_GIVER, sats: 80, wallet: true }],
      termDays: 2,
      fundedAt: new Date(Date.UTC(2026, 10, 15, 12)),
      now: Date.UTC(2026, 10, 27, 12),
    });
    const today = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(today).toEqual([
      {
        messageId: restartId,
        accountId: AUTHOR,
        name: 'Ada',
        currency: 'BTC',
        outstanding: 80,
        overdue: false,
      },
    ]);
    const ledger = (await (await app.request(`/messages/${restartId}/repayment`)).json()) as {
      startsOn: string | null;
      repayments: { dayIndex: number; dueOn: string | null }[];
    };
    expect(ledger.startsOn).toBe('2026-11-28');
    expect(ledger.repayments.map((line) => [line.dayIndex, line.dueOn])).toEqual([
      [0, '2026-11-28'],
      [1, '2026-11-29'],
    ]);
    clock.now = Date.UTC(2026, 10, 28, 12);
    const restartDay = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(restartDay[0]?.overdue).toBe(false);
    clock.now = Date.UTC(2026, 10, 29, 12);
    const dayAfter = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(dayAfter[0]?.overdue).toBe(true);
  });

  it('keeps every start of the open loans on 2026-11-28 and none overdue on 2026-11-27', async () => {
    // Fills on 2026-11-09, 2026-11-16 and 2026-11-17: every one starts on
    // 2026-11-28, the earliest start.
    const cases = [
      { id: EARLY_CREDIT, fundedAt: FILLED_EARLY },
      {
        id: '15151515-1515-4151-8151-151515151515',
        fundedAt: new Date(Date.UTC(2026, 10, 16, 12)),
      },
      {
        id: '16161616-1616-4161-8161-161616161616',
        fundedAt: new Date(Date.UTC(2026, 10, 17, 12)),
      },
    ];
    for (const entry of cases) {
      const { app } = await loanSetup({
        messageId: entry.id,
        givers: [{ id: WALLET_GIVER, sats: 80, wallet: true }],
        termDays: 30,
        fundedAt: entry.fundedAt,
        now: Date.UTC(2026, 10, 27, 12),
      });
      const listed = (await (await openLoans(app)).json()) as OpenLoan[];
      expect(listed[0]).toMatchObject({ messageId: entry.id, overdue: false });
      const ledger = (await (await app.request(`/messages/${entry.id}/repayment`)).json()) as {
        startsOn: string | null;
      };
      expect(ledger.startsOn).toBe('2026-11-28');
    }
  });

  it('reports a fiat remainder in loan cents and matches the public ledger', async () => {
    const withoutSpot = await loanSetup({
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true, fiatAmount: '1.50' }],
      termDays: 1,
      goalCurrency: 'CHF',
      goalAmount: '9.99',
      fundedAt: new Date(Date.UTC(2027, 1, 27, 12)),
    });
    const hidden = (await (await openLoans(withoutSpot.app)).json()) as OpenLoan[];
    expect(hidden[0]).toMatchObject({ currency: 'CHF', outstanding: '1.50', overdue: true });
    expect(typeof hidden[0]?.outstanding).toBe('string');
    expect((await withoutSpot.app.request(`/messages/${CREDIT}/repayment`)).status).toBe(503);

    const { app, messages } = await loanSetup({
      givers: [{ id: WALLET_GIVER, sats: 21, wallet: true, fiatAmount: '1.50' }],
      termDays: 1,
      goalCurrency: 'CHF',
      goalAmount: '9.99',
      fundedAt: new Date(Date.UTC(2027, 1, 27, 12)),
      rates: async () => spot({ CHF: '100000.00' }),
    });
    const before = (await (await openLoans(app)).json()) as OpenLoan[];
    const ledgerBefore = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as {
      currency: string;
      repayments: {
        amount: string | null;
        paidAmount: string | null;
        sats: number | null;
        paidSats: number;
      }[];
    };
    expect(before[0]?.outstanding).toBe('1.50');
    expect(before[0]?.outstanding).toBe(outstandingFromLedger(ledgerBefore));
    await messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 40n,
      sats: 9,
      shareUnits: 150n,
      paidAt: new Date(MONDAY),
    });
    const after = (await (await openLoans(app)).json()) as OpenLoan[];
    const ledgerAfter = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as {
      currency: string;
      repayments: {
        amount: string | null;
        paidAmount: string | null;
        sats: number | null;
        paidSats: number;
      }[];
    };
    expect(after[0]?.outstanding).toBe('1.10');
    expect(after[0]?.outstanding).toBe(outstandingFromLedger(ledgerAfter));
    expect(after[0]?.currency).toBe('CHF');
  });

  it('matches a partial bitcoin repayment to the public ledger', async () => {
    const { app, messages } = await loanSetup({
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
      termDays: 1,
      fundedAt: new Date(Date.UTC(2027, 1, 27, 12)),
    });
    await messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: WALLET_GIVER,
      partIndex: 0,
      units: 40n,
      sats: 40,
      shareUnits: 100n,
      paidAt: new Date(MONDAY),
    });
    const listed = (await (await openLoans(app)).json()) as OpenLoan[];
    const ledger = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as {
      currency: string;
      repayments: {
        amount: string | null;
        paidAmount: string | null;
        sats: number | null;
        paidSats: number;
      }[];
    };
    expect(listed[0]?.currency).toBe('BTC');
    expect(listed[0]?.outstanding).toBe(60);
    expect(listed[0]?.outstanding).toBe(outstandingFromLedger(ledger));
    expect(listed[0]?.overdue).toBe(true);
  });

  it('orders overdue loans first, then currency, then the remainder', async () => {
    const fundedOverdue = new Date(Date.UTC(2027, 1, 27, 12));
    const fundedToday = new Date(Date.UTC(2027, 1, 28, 12));
    const btcHigh = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const btcLowA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const btcLowB = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    const chfHigh = 'd1111111-1111-4111-8111-111111111111';
    const chfLow = 'd2222222-2222-4222-8222-222222222222';
    const btcToday = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
    const usdToday = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
    const { app, messages } = await loanSetup({
      messageId: btcHigh,
      givers: [{ id: WALLET_GIVER, sats: 500, wallet: true }],
      termDays: 2,
      fundedAt: fundedOverdue,
    });
    const btc = {
      fundedAt: fundedOverdue,
      termDays: 2,
      accountId: AUTHOR,
      name: 'Ada',
      goalCurrency: null,
      goalAmount: null,
      fiatAmount: null,
    };
    await addFundedLoan(messages, { ...btc, id: btcLowA, sats: 200 });
    await addFundedLoan(messages, { ...btc, id: btcLowB, sats: 200 });
    await addFundedLoan(messages, {
      id: chfHigh,
      sats: 21,
      fundedAt: fundedOverdue,
      termDays: 2,
      accountId: AUTHOR,
      name: 'Ada',
      goalCurrency: 'CHF',
      goalAmount: '10.00',
      fiatAmount: '10.00',
    });
    await addFundedLoan(messages, {
      id: chfLow,
      sats: 21,
      fundedAt: fundedOverdue,
      termDays: 2,
      accountId: AUTHOR,
      name: 'Ada',
      goalCurrency: 'CHF',
      goalAmount: '2.00',
      fiatAmount: '2.00',
    });
    await addFundedLoan(messages, {
      id: btcToday,
      sats: 9000,
      fundedAt: fundedToday,
      termDays: 1,
      accountId: AUTHOR,
      name: 'Ada',
      goalCurrency: null,
      goalAmount: null,
      fiatAmount: null,
    });
    await addFundedLoan(messages, {
      id: usdToday,
      sats: 21,
      fundedAt: fundedToday,
      termDays: 1,
      accountId: AUTHOR,
      name: 'Ada',
      goalCurrency: 'USD',
      goalAmount: '3.00',
      fiatAmount: '3.00',
    });
    const first = (await (await openLoans(app)).json()) as OpenLoan[];
    const second = (await (await openLoans(app)).json()) as OpenLoan[];
    expect(second).toEqual(first);
    expect(first.map((row) => row.messageId)).toEqual([
      btcHigh,
      btcLowA,
      btcLowB,
      chfHigh,
      chfLow,
      btcToday,
      usdToday,
    ]);
    expect(first.map((row) => [row.currency, row.outstanding, row.overdue])).toEqual([
      ['BTC', 500, true],
      ['BTC', 200, true],
      ['BTC', 200, true],
      ['CHF', '10.00', true],
      ['CHF', '2.00', true],
      ['BTC', 9000, false],
      ['USD', '3.00', false],
    ]);
  });

  it('answers 503 when a funded loan has no computable debt', async () => {
    const { app, messages } = await loanSetup({
      givers: [{ id: WALLET_GIVER, sats: 100, wallet: true }],
      termDays: 1,
    });
    await addFundedLoan(messages, {
      id: 'abababab-abab-4bab-8bab-ababababab99',
      sats: 21,
      fundedAt: new Date(Date.UTC(2027, 1, 27, 12)),
      termDays: 1,
      accountId: AUTHOR,
      name: 'Ada',
      goalCurrency: 'USD',
      goalAmount: null,
      fiatAmount: null,
    });
    const response = await openLoans(app);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Ask amount is unavailable' });
  });

  it('answers 503 when funded credits cannot be read', async () => {
    const failing = await loanSetup();
    vi.spyOn(failing.messages, 'listFundedCredits').mockRejectedValue(new Error('db down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const response = await openLoans(failing.app);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Messages are unavailable' });
      expect(String(warn.mock.calls[0]?.[0])).toContain('loans.open.failed');
    } finally {
      warn.mockRestore();
    }
  });

  function lenderInvoice(
    id: string,
    messageId: string,
    payerAccountId: string,
    description: string | null = null,
  ): MessageInvoiceAttempt {
    return {
      id,
      createdAt: new Date(Date.UTC(2027, 1, 22)),
      messageId,
      payerAccountId,
      authorAccountId: AUTHOR,
      amountSats: 500,
      lightningAddress: 'ada@example.test',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: BOLT11,
      paymentHash: null,
      description,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
  }

  async function markPaid(
    messages: InMemoryMessageStore,
    accountId: string,
    days: readonly number[],
    dueSats: number,
  ): Promise<void> {
    for (const dayIndex of days) {
      await messages.markRepaymentPaid({
        messageId: CREDIT,
        dayIndex,
        recipientAccountId: accountId,
        dueSats,
        paidAt: new Date(MONDAY),
      });
    }
  }

  interface Ledger {
    daysDue: number;
    daysPaid: number;
    waitingShares: number;
    repayments: { dayIndex: number; accountId: string; status: string; waiting: boolean }[];
    next: { dayIndex: number; recipientAccountId: string } | null;
  }

  it('keeps a share that waits for a giver without a wallet out of due and behind', async () => {
    const { app, messages } = await loanSetup({ now: Date.UTC(2027, 2, 2, 12), termDays: 4 });
    await markPaid(messages, WALLET_GIVER, [0, 1, 2], 75);
    const ledger = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as Ledger;
    expect(ledger.daysDue).toBe(3);
    expect(ledger.daysPaid).toBe(3);
    expect(ledger.waitingShares).toBe(3);
    expect(
      ledger.repayments.map((line) => [line.dayIndex, line.accountId, line.status, line.waiting]),
    ).toEqual([
      [0, NO_WALLET, 'due', true],
      [0, WALLET_GIVER, 'paid', false],
      [1, NO_WALLET, 'due', true],
      [1, WALLET_GIVER, 'paid', false],
      [2, NO_WALLET, 'due', true],
      [2, WALLET_GIVER, 'paid', false],
      [3, NO_WALLET, 'scheduled', false],
      [3, WALLET_GIVER, 'scheduled', false],
    ]);
    expect(ledger.next).toBeNull();
    const loan = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(loan).toMatchObject({
      daysDue: 3,
      daysPaid: 3,
      due: { payableSats: 0, waitingSats: 375, waitingShares: 3, behindDays: 0 },
    });
  });

  it('makes a waiting share payable once the wallet is verified, without days behind before it', async () => {
    const { app, auth, messages, clock } = await loanSetup({ termDays: 5 });
    await markPaid(messages, WALLET_GIVER, [0, 1, 2, 3], 60);
    const key = `02${'7'.repeat(64)}`;
    await auth.claimSparkPubkey(NO_WALLET, key);
    // Verified on day 1 (2027-03-01): day 0 never counts as behind, day 1 onwards does.
    expect(await auth.markSparkPubkeyVerified(NO_WALLET, key, 'giver1', clock.now)).toBe(true);
    const sameDay = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as Ledger;
    expect(sameDay).toMatchObject({ daysDue: 2, daysPaid: 1, waitingShares: 0 });
    expect(sameDay.next).toMatchObject({ dayIndex: 0, recipientAccountId: NO_WALLET });
    expect(sameDay.repayments.every((line) => !line.waiting)).toBe(true);
    clock.now = Date.UTC(2027, 2, 3, 12);
    const later = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as Ledger;
    expect(later).toMatchObject({ daysDue: 4, daysPaid: 1, waitingShares: 0 });
    const loan = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(loan).toMatchObject({
      daysDue: 4,
      daysPaid: 1,
      due: { payableSats: 400, payablePeople: 1, waitingShares: 0, behindDays: 2 },
    });
  });

  it('keeps the due figures of givers who all had a wallet before the start', async () => {
    const { app } = await loanSetup({
      givers: [
        { id: WALLET_GIVER, sats: 300, wallet: true },
        { id: NO_WALLET, sats: 500, wallet: true },
      ],
      now: Date.UTC(2027, 2, 3, 12),
      termDays: 5,
    });
    const ledger = (await (await app.request(`/messages/${CREDIT}/repayment`)).json()) as Ledger;
    expect(ledger).toMatchObject({ daysDue: 4, daysPaid: 0, waitingShares: 0 });
    expect(ledger.repayments.every((line) => !line.waiting)).toBe(true);
    const loan = ((await (await loans(app)).json()) as { loans: Record<string, unknown>[] })
      .loans[0];
    expect(loan).toMatchObject({
      daysDue: 4,
      daysPaid: 0,
      due: { payableSats: 640, waitingShares: 0, behindDays: 3 },
    });
  });

  it('tells a lender without a wallet how many repayments wait for them', async () => {
    const { app, messages, auth } = await loanSetup({ termDays: 4 });
    await auth.createSession({ token: NO_WALLET, accountId: NO_WALLET, createdAt: MONDAY });
    await auth.createSession({ token: WALLET_GIVER, accountId: WALLET_GIVER, createdAt: MONDAY });
    const unfunded = '12121212-1212-4212-8212-121212121212';
    const hidden = '13131313-1313-4313-8313-131313131313';
    const gift = '14141414-1414-4414-8414-141414141414';
    for (const [id, extra] of [
      [unfunded, { goalRepayable: true, goalTermDays: 4 }],
      [hidden, { goalRepayable: true, goalTermDays: 4, goalFundedAt: new Date(MONDAY) }],
      [gift, {}],
    ] as const) {
      await messages.create({
        id,
        accountId: AUTHOR,
        name: 'Ada',
        text: 'other note',
        createdAt: new Date(Date.UTC(2027, 1, 22)),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        goalSats: 1000,
        ...extra,
      });
    }
    await messages.markDeleted(hidden, new Date(MONDAY), AUTHOR);
    for (const invoice of [
      lenderInvoice('inv-credit', CREDIT, NO_WALLET),
      lenderInvoice('inv-credit-again', CREDIT, NO_WALLET),
      lenderInvoice('inv-repay', SECOND_CREDIT, NO_WALLET, `repay:0:${NO_WALLET}`),
      lenderInvoice('inv-unfunded', unfunded, NO_WALLET),
      lenderInvoice('inv-hidden', hidden, NO_WALLET),
      lenderInvoice('inv-gift', gift, NO_WALLET),
      lenderInvoice('inv-unknown', '15151515-1515-4515-8515-151515151515', NO_WALLET),
      lenderInvoice('inv-wallet', CREDIT, WALLET_GIVER),
    ]) {
      await messages.recordInvoiceAttempt(invoice);
    }
    const lender = (token: string): Promise<Response> =>
      Promise.resolve(app.request('/me/loans', { headers: { authorization: `Bearer ${token}` } }));
    expect(await (await lender(NO_WALLET)).json()).toEqual({
      sundayRest: false,
      loans: [],
      lenderWaiting: { shares: 2, loans: 1, sats: 250 },
    });
    await markPaid(messages, NO_WALLET, [0], 125);
    expect(
      ((await (await lender(NO_WALLET)).json()) as Record<string, unknown>)['lenderWaiting'],
    ).toEqual({
      shares: 1,
      loans: 1,
      sats: 125,
    });
    await markPaid(messages, NO_WALLET, [1], 125);
    expect(
      ((await (await lender(NO_WALLET)).json()) as Record<string, unknown>)['lenderWaiting'],
    ).toEqual({
      shares: 0,
      loans: 0,
      sats: 0,
    });
    const listed = vi.spyOn(messages, 'listInvoiceAttemptsForPayer');
    expect(
      ((await (await lender(WALLET_GIVER)).json()) as Record<string, unknown>)['lenderWaiting'],
    ).toEqual({
      shares: 0,
      loans: 0,
      sats: 0,
    });
    expect(listed).not.toHaveBeenCalled();
  });

  it('counts only the unpaid remainder waiting for a lender without a wallet', async () => {
    const { app, messages, auth } = await loanSetup({
      now: SUNDAY,
      termDays: 2,
      givers: [{ id: NO_WALLET, sats: 250, wallet: false }],
    });
    await auth.createSession({ token: NO_WALLET, accountId: NO_WALLET, createdAt: SUNDAY });
    await messages.recordInvoiceAttempt(lenderInvoice('inv-partly-repaid', CREDIT, NO_WALLET));
    await messages.markRepaymentPartPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: NO_WALLET,
      partIndex: 0,
      units: 25n,
      sats: 25,
      shareUnits: 125n,
      paidAt: new Date(SUNDAY),
    });

    const response = await app.request('/me/loans', {
      headers: { authorization: `Bearer ${NO_WALLET}` },
    });

    expect(response.status).toBe(200);
    expect(((await response.json()) as Record<string, unknown>)['lenderWaiting']).toEqual({
      shares: 1,
      loans: 1,
      sats: 100,
    });
  });

  it('does not load the spot for fully reserved lender shares', async () => {
    const setup = async (
      rates: () => Promise<FxSpotQuote>,
      claimOnly: boolean,
    ): Promise<{ app: Hono; auth: InMemoryAuthStore; messages: InMemoryMessageStore }> => {
      const result = await loanSetup({
        goalCurrency: 'USD',
        goalAmount: '0.21',
        termDays: 1,
        rates,
        givers: [{ id: NO_WALLET, sats: 21, wallet: false, fiatAmount: '0.21' }],
      });
      await result.auth.createSession({
        token: NO_WALLET,
        accountId: NO_WALLET,
        createdAt: result.clock.now,
      });
      await result.messages.recordInvoiceAttempt(
        lenderInvoice(`funding-${claimOnly ? 'claimed' : 'open'}`, CREDIT, NO_WALLET),
      );
      const paymentHash = claimOnly ? 'ae'.repeat(32) : null;
      await result.messages.recordInvoiceAttempt({
        ...openPartAttempt(21, 21n, 21n, new Date(result.clock.now)),
        authorAccountId: NO_WALLET,
        lightningAddress: 'giver0@example.test',
        paymentHash,
        description: repaymentPartDescription(0, NO_WALLET, 0, 21n, 21n),
      });
      if (paymentHash !== null) {
        await result.messages.claimZapPayment(
          paymentHash,
          'claim-only-lender-part',
          new Date(result.clock.now),
        );
      }
      return result;
    };
    const request = (app: Hono): Promise<Response> =>
      Promise.resolve(
        app.request('/me/loans', { headers: { authorization: `Bearer ${NO_WALLET}` } }),
      );

    const pricedRates = vi.fn<() => Promise<FxSpotQuote>>(async () => spot({ USD: '100000.00' }));
    const priced = await setup(pricedRates, true);
    const claimed = await request(priced.app);
    expect(claimed.status).toBe(200);
    expect(await claimed.json()).toMatchObject({ lenderWaiting: { sats: 21 } });
    expect(pricedRates).not.toHaveBeenCalled();

    const failingRates = vi.fn<() => Promise<FxSpotQuote>>(() =>
      Promise.reject(new Error('spot down')),
    );
    const failing = await setup(failingRates, true);
    const available = await request(failing.app);
    expect(available.status).toBe(200);
    expect(await available.json()).toMatchObject({ lenderWaiting: { sats: 21 } });
    expect(failingRates).not.toHaveBeenCalled();

    const fixedRates = vi.fn<() => Promise<FxSpotQuote>>(async () => spot({ USD: '100000.00' }));
    const fixed = await setup(fixedRates, false);
    const open = await request(fixed.app);
    expect(open.status).toBe(200);
    expect(await open.json()).toMatchObject({ lenderWaiting: { sats: 21 } });
    expect(fixedRates).not.toHaveBeenCalled();
  });

  it('leaves the lender sum null without a spot and answers 503 when a lent loan cannot be computed', async () => {
    const fiat = await loanSetup({ goalCurrency: 'USD', termDays: 4 });
    await fiat.auth.createSession({ token: NO_WALLET, accountId: NO_WALLET, createdAt: MONDAY });
    await fiat.messages.recordInvoiceAttempt(lenderInvoice('inv-fiat', CREDIT, NO_WALLET));
    const request = (app: Hono): Promise<Response> =>
      Promise.resolve(
        app.request('/me/loans', { headers: { authorization: `Bearer ${NO_WALLET}` } }),
      );
    const unpriced = await request(fiat.app);
    expect(((await unpriced.json()) as Record<string, unknown>)['lenderWaiting']).toEqual({
      shares: 2,
      loans: 1,
      sats: null,
    });
    const broken = await loanSetup({ goalCurrency: 'USD', goalAmount: null, termDays: 4 });
    await broken.auth.createSession({ token: NO_WALLET, accountId: NO_WALLET, createdAt: MONDAY });
    await broken.messages.recordInvoiceAttempt(lenderInvoice('inv-broken', CREDIT, NO_WALLET));
    const res = await request(broken.app);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Ask amount is unavailable' });
  });

  it('leaves out a loan the lender only tried to give to', async () => {
    const { app, messages, auth } = await loanSetup({ termDays: 4 });
    await auth.createSession({ token: NO_WALLET, accountId: NO_WALLET, createdAt: MONDAY });
    await messages.create({
      id: SECOND_CREDIT,
      accountId: AUTHOR,
      name: 'Ada',
      text: 'other loan',
      createdAt: new Date(Date.UTC(2027, 1, 22)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 1000,
      goalRepayable: true,
      goalTermDays: 4,
      goalFundedAt: new Date(Date.UTC(2027, 1, 27, 12)),
      goalCurrency: 'USD',
      goalAmount: null,
    });
    await messages.recordInvoiceAttempt(lenderInvoice('inv-credit', CREDIT, NO_WALLET));
    await messages.recordInvoiceAttempt({
      ...lenderInvoice('inv-tried', SECOND_CREDIT, NO_WALLET),
      result: 'unreachable',
    });
    const res = await app.request('/me/loans', {
      headers: { authorization: `Bearer ${NO_WALLET}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>)['lenderWaiting']).toEqual({
      shares: 2,
      loans: 1,
      sats: 250,
    });
  });

  it('leaves read sat fields null when the spot cannot be read', async () => {
    const rates = (): Promise<FxSpotQuote | null> => Promise.reject(new Error('rate down'));
    for (const fundedAt of [undefined, null]) {
      const failing = await loanSetup({
        goalCurrency: 'USD',
        rates,
        termDays: 4,
        ...(fundedAt === null ? { fundedAt } : {}),
      });
      const res = await loans(failing.app);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        loans: [{ totalSats: null, maxSats: null }],
      });
    }
    const lent = await loanSetup({ goalCurrency: 'USD', rates, termDays: 4 });
    await lent.auth.createSession({ token: NO_WALLET, accountId: NO_WALLET, createdAt: MONDAY });
    await lent.messages.recordInvoiceAttempt(lenderInvoice('inv-fiat', CREDIT, NO_WALLET));
    const res = await lent.app.request('/me/loans', {
      headers: { authorization: `Bearer ${NO_WALLET}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      lenderWaiting: { shares: 2, loans: 1, sats: null },
    });
  });

  describe('after the giver replaced the wallet', () => {
    const OPERATOR_URL = 'https://operator.test';
    const OPEN_PAYMENT = { error: 'A payment for this share is still open' };
    const DUE = `/messages/${CREDIT}/repayment/due`;
    const SINGLE = `/messages/${CREDIT}/repayment`;

    interface Bill {
      dayIndex: number;
      pr: string;
      amountSats: number;
      sparkInvoice: string | null;
    }

    /** Fake LNURL server and Spark coordinator; every invoice it makes is a new one. */
    interface Network {
      minted: number;
      /** Payment hashes the LNURL server was asked about. */
      verified: string[];
      settled: Set<string>;
      lnurlDown: boolean;
      /** Replaces the answer of the LNURL server about a bill. */
      verifyReply: (() => Response) | null;
      /** Coordinator status per Spark invoice; 0 (not found) when absent. */
      sparkStatus: Map<string, number>;
      operatorDown: boolean;
      /** Questions to the coordinator. */
      operatorCalls: number;
      /** Username whose wallet refuses zaps. */
      refused: string | null;
      fetchImpl: FetchFn;
    }

    const billHash = (n: number): string => n.toString(16).padStart(64, '0');
    const billPr = (n: number, sats: number): string => `lnbcbill${n}x${sats * 1000}`;

    function network(): Network {
      const wallet = anyWalletFetch();
      const grpcFrame = (flags: number, payload: Uint8Array): Uint8Array => {
        const header = new Uint8Array(5);
        header[0] = flags;
        new DataView(header.buffer).setUint32(1, payload.byteLength);
        return concatBytes(header, payload);
      };
      const state: Network = {
        minted: 0,
        verified: [],
        settled: new Set(),
        lnurlDown: false,
        verifyReply: null,
        sparkStatus: new Map(),
        operatorDown: false,
        operatorCalls: 0,
        refused: null,
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.startsWith(OPERATOR_URL)) {
            state.operatorCalls += 1;
            if (state.operatorDown) {
              return new Response('', { status: 503 });
            }
            const entries = decodeProto((init?.body as Uint8Array).subarray(5))
              .filter((field) => field.field === 3)
              .map((field) => new TextDecoder().decode(field.value as Uint8Array))
              .map((invoice) =>
                protoBytesField(
                  2,
                  concatBytes(
                    protoBytesField(1, invoice),
                    protoVarintField(2, state.sparkStatus.get(invoice) ?? 0),
                  ),
                ),
              );
            return new Response(
              concatBytes(
                grpcFrame(0, concatBytes(...entries)),
                grpcFrame(0x80, new TextEncoder().encode('grpc-status: 0')),
              ),
            );
          }
          const verify = /\/verify\/([0-9a-f]{64})$/.exec(url)?.[1];
          if (verify !== undefined) {
            state.verified.push(verify);
            if (state.verifyReply !== null) {
              return state.verifyReply();
            }
            return state.lnurlDown
              ? new Response('', { status: 503 })
              : Response.json({ status: 'OK', settled: state.settled.has(verify) });
          }
          if (url.includes('/invoice?')) {
            state.minted += 1;
            const msat = Number(new URL(url).searchParams.get('amount'));
            return Response.json({ pr: billPr(state.minted, msat / 1000) });
          }
          if (state.refused !== null && url.endsWith(`/lnurlp/${state.refused}`)) {
            return anyWalletFetch({ allowsNostr: false })(input);
          }
          return wallet(input);
        },
      };
      return state;
    }

    /** Let the bills of {@link network} decode to their own payment hash and amount. */
    async function withBills(run: () => Promise<void>): Promise<void> {
      const bolt11 = await import('@/lib/bolt11');
      const core = (pr: string): { paymentHash: string; amountMsat: number } | null => {
        const match = /^lnbcbill(\d+)x(\d+)$/.exec(pr);
        return match === null
          ? null
          : { paymentHash: billHash(Number(match[1])), amountMsat: Number(match[2]) };
      };
      const spies = [
        vi.spyOn(bolt11, 'inspectBolt11').mockImplementation((pr) => {
          const decoded = core(pr);
          return decoded === null
            ? null
            : { ...decoded, description: null, descriptionHash: null, expirySeconds: null };
        }),
        vi.spyOn(bolt11, 'decodeBolt11').mockImplementation(core),
      ];
      try {
        await withNip57(run);
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    }

    /**
     * A loan of one wallet-backed giver whose due shares were billed before the
     * replacement. The old bills live one hour and have expired, unless
     * `expired` is false.
     */
    async function billedThenReplaced(
      options: Parameters<typeof loanSetup>[0] & {
        spark?: boolean;
        operator?: boolean;
        expired?: boolean;
      } = {},
    ) {
      const { spark = true, operator = true, expired = true, ...loan } = options;
      const net = network();
      const sparkStore = new InMemorySparkInvoiceStore();
      const setup = await loanSetup({
        givers: [{ id: WALLET_GIVER, sats: 300, wallet: true, sparkPubkey: PINNED.oldSparkPubkey }],
        fetchImpl: net.fetchImpl,
        ...(spark ? { sparkStore } : {}),
        ...(operator ? { sparkOperatorUrl: OPERATOR_URL } : {}),
        ...loan,
      });
      const old = await due(setup.app);
      setup.clock.now += 60_000;
      await replacePinnedWallet(setup.auth, setup.clock.now, {
        accountId: WALLET_GIVER,
        username: 'giver0',
      });
      setup.clock.now += expired ? 2 * 60 * 60_000 : 60_000;
      return { ...setup, net, sparkStore, old };
    }

    type Billed = Awaited<ReturnType<typeof billedThenReplaced>>;

    /** One pass of the Spark invoice worker over the setup. */
    function tick({ auth, messages, clock, net, sparkStore }: Billed): Promise<void> {
      return runSparkInvoiceTick({
        store: sparkStore,
        config: { zapNsec: new Uint8Array(32).fill(0x11), operatorUrl: OPERATOR_URL },
        fetchImpl: net.fetchImpl,
        publisher: new RecordingPublisher(),
        ingest: (event, workerReceipt) =>
          ingestZapReceipt(
            event,
            {
              store: messages,
              auth,
              querier: new RecordingQuerier(),
              urls: [],
              timeoutMs: 50,
              now: () => clock.now,
              fetchImpl: net.fetchImpl,
              lnurlServer: LNURL_SERVER,
            },
            workerReceipt,
          ),
        claims: messages,
        transferClaims: new InMemorySparkTransferClaims(),
        notifyPayment: async () => 'queued',
        now: () => clock.now,
      });
    }

    /** Payment hashes stored as unpaid, one entry per row. */
    async function storedUnpaid(messages: InMemoryMessageStore): Promise<(string | null)[]> {
      return (await messages.listInvoiceAttemptsForMessage(CREDIT))
        .filter((attempt) => attempt.result === 'replaced_bill_unpaid')
        .map((attempt) => attempt.paymentHash)
        .sort();
    }

    async function due(app: Hono): Promise<Bill[]> {
      const res = await post(app, DUE);
      expect(res.status).toBe(200);
      return ((await res.json()) as { bills: Bill[] }).bills;
    }

    function payAmount(app: Hono, amount: string): Promise<Response> {
      return Promise.resolve(
        app.request(SINGLE, {
          method: 'POST',
          headers: { authorization: `Bearer ${AUTHOR}`, 'content-type': 'application/json' },
          body: JSON.stringify({ amount }),
        }),
      );
    }

    it('holds a share while its old bill is still payable, and asks nobody', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { app, clock, net, old } = await billedThenReplaced({ expired: false });
        expect(old).toHaveLength(2);
        const maximum = async (): Promise<unknown> =>
          ((await (await loans(app)).json()) as { loans: { maxSats: number }[] }).loans[0]?.maxSats;
        // Both would answer "unpaid", but the bills live one hour; ten more
        // minutes cover a payment that was sent just before expiry.
        for (const minutes of [2, 59, 69]) {
          clock.now = MONDAY + minutes * 60_000;
          for (const res of [
            await post(app, SINGLE),
            await post(app, DUE),
            await payAmount(app, '100'),
          ]) {
            expect(res.status).toBe(409);
            expect(await res.json()).toEqual(OPEN_PAYMENT);
          }
          expect(await maximum()).toBe(0);
        }
        expect([net.minted, net.verified.length, net.operatorCalls]).toEqual([2, 0, 0]);

        clock.now = MONDAY + 70 * 60_000;
        expect(await maximum()).toBe(300);
        expect([net.verified.length, net.operatorCalls]).toEqual([0, 0]);
        expect((await due(app)).map((bill) => bill.pr)).toEqual([billPr(3, 150), billPr(4, 150)]);
        warn.mockRestore();
      });
    });

    it('asks about an expired old bill once and still credits a later payment of it', async () => {
      await withBills(async () => {
        const setup = await billedThenReplaced({ now: SUNDAY });
        const { app, messages, clock, net, sparkStore, old } = setup;
        expect(await (await post(app, SINGLE)).json()).toMatchObject({ pr: billPr(2, 150) });
        expect(await storedUnpaid(messages)).toEqual([billHash(1)]);
        expect([net.verified, net.operatorCalls]).toEqual([[billHash(1)], 1]);

        // Not asked again: not for the open new bill, and not after that expired.
        await due(app);
        clock.now += 2 * 60 * 60_000;
        expect((await due(app)).map((bill) => bill.pr)).toEqual([billPr(3, 150)]);
        expect([net.verified, net.operatorCalls]).toEqual([[billHash(1)], 1]);
        expect(await storedUnpaid(messages)).toEqual([billHash(1)]);

        // The bill itself is untouched, so the worker credits a `finalized` one.
        const [row] = await sparkStore.listByPaymentHashes([billHash(1)]);
        expect(row?.status).toBe('open');
        await sparkStore.issue({ ...row!, createdAt: new Date(clock.now) });
        net.sparkStatus.set(old[0]?.sparkInvoice as string, 2);
        await tick(setup);
        expect(
          (await messages.listRepayments(CREDIT)).map((paid) => [paid.dayIndex, paid.dueSats]),
        ).toEqual([[0, 150]]);
      });
    });

    it('holds a share paid through Spark while free in-app payments are off', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const setup = await billedThenReplaced({ now: SUNDAY });
        const { auth, messages, clock, net, sparkStore, old } = setup;
        net.sparkStatus.set(old[0]?.sparkInvoice as string, 2);
        /** The api started again on the same data with another configuration. */
        const restarted = (env: Record<string, string>): Hono =>
          createApp({
            env: {
              LNURL_SERVER_URL: LNURL_SERVER.baseUrl,
              PUBLIC_BASE_URL: LNURL_SERVER.publicBaseUrl,
              ...env,
            },
            authStore: auth,
            messageStore: messages,
            nostrKek: parseNostrKek('11'.repeat(32)),
            now: () => clock.now,
            fetchImpl: net.fetchImpl,
            sparkInvoiceStore: sparkStore,
            operatorSigners: null,
          });

        // The LNURL server would answer `settled: false`; that says nothing about Spark.
        const off = restarted({});
        for (const res of [
          await post(off, SINGLE),
          await post(off, DUE),
          await payAmount(off, '150'),
        ]) {
          expect(res.status).toBe(409);
          expect(await res.json()).toEqual(OPEN_PAYMENT);
        }
        expect(await storedUnpaid(messages)).toEqual([]);
        expect([net.minted, net.operatorCalls]).toEqual([1, 0]);

        // On again, the coordinator is asked and the worker credits the payment.
        const on = restarted({
          LNURL_ZAP_NSEC_HEX: '11'.repeat(32),
          SPARK_OPERATOR_URL: OPERATOR_URL,
        });
        expect((await post(on, DUE)).status).toBe(409);
        expect(await storedUnpaid(messages)).toEqual([]);
        expect([net.minted, net.operatorCalls]).toEqual([1, 1]);
        await tick(setup);
        expect(
          (await messages.listRepayments(CREDIT)).map((paid) => [paid.dayIndex, paid.dueSats]),
        ).toEqual([[0, 150]]);
        warn.mockRestore();
      });
    });

    /** Let the giver replace the wallet after the next plan has read it. */
    function replaceAfterPlanRead({
      auth,
      messages,
      clock,
    }: Pick<Billed, 'auth' | 'messages' | 'clock'>): void {
      const claimOnly = messages.isClaimOnlyRepaymentInvoice.bind(messages);
      vi.spyOn(messages, 'isClaimOnlyRepaymentInvoice').mockImplementationOnce(async (...args) => {
        await replacePinnedWallet(auth, clock.now, {
          accountId: WALLET_GIVER,
          username: 'giver0',
        });
        return claimOnly(...args);
      });
    }

    it('does not hand out an open bill whose wallet was replaced after planning', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const requests: [string, (app: Hono) => Promise<Response>][] = [
          ['single', (app) => post(app, SINGLE)],
          ['due', (app) => post(app, DUE)],
          ['amount', (app) => payAmount(app, '150')],
        ];
        for (const spark of [true, false]) {
          for (const [route, request] of requests) {
            const name = `${route}, spark ${spark}`;
            const net = network();
            const setup = await loanSetup({
              now: SUNDAY,
              givers: [
                { id: WALLET_GIVER, sats: 300, wallet: true, sparkPubkey: PINNED.oldSparkPubkey },
              ],
              fetchImpl: net.fetchImpl,
              sparkInvoices: spark,
            });
            expect(await due(setup.app), name).toHaveLength(1);
            setup.clock.now += 60_000;
            replaceAfterPlanRead(setup);
            const res = await request(setup.app);
            expect(res.status, name).toBe(409);
            expect(await res.json(), name).toEqual(OPEN_PAYMENT);
            expect(net.minted, name).toBe(1);
          }
        }
        warn.mockRestore();
      });
    });

    it('keeps later days payable when a part bill was replaced after planning', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const net = network();
        const setup = await loanSetup({
          givers: [
            { id: WALLET_GIVER, sats: 300, wallet: true, sparkPubkey: PINNED.oldSparkPubkey },
          ],
          fetchImpl: net.fetchImpl,
          sparkInvoices: true,
        });
        expect((await payAmount(setup.app, '100')).status).toBe(200);
        setup.clock.now += 60_000;
        replaceAfterPlanRead(setup);
        expect((await due(setup.app)).map((bill) => [bill.dayIndex, bill.pr])).toEqual([
          [1, billPr(2, 150)],
        ]);
        expect(net.minted).toBe(2);
        warn.mockRestore();
      });
    });

    it('stores one answer per old bill when two requests ask at the same time', async () => {
      await withBills(async () => {
        const { app, messages, net } = await billedThenReplaced({ now: SUNDAY });
        const [first, second] = await Promise.all([due(app), due(app)]);
        expect(net.operatorCalls).toBe(2);
        expect(await storedUnpaid(messages)).toEqual([billHash(1)]);
        expect(first.map((bill) => bill.pr)).toEqual([billPr(2, 150)]);
        expect(second).toEqual(first);
        expect(net.minted).toBe(2);
      });
    });

    it('holds the share when the answer about an old bill cannot be stored', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { app, messages, net } = await billedThenReplaced({ now: SUNDAY });
        const record = vi
          .spyOn(messages, 'recordInvoiceAttempt')
          .mockRejectedValueOnce(new Error('store down'));
        expect((await post(app, DUE)).status).toBe(409);
        expect(net.minted).toBe(1);
        expect(
          warn.mock.calls.some((call) => String(call[0]).includes('message.invoice.record_failed')),
        ).toBe(true);
        record.mockRestore();
        expect((await due(app)).map((bill) => bill.pr)).toEqual([billPr(2, 150)]);
        warn.mockRestore();
      });
    });

    it('asks about at most 60 old bills and for at most 6 s in one request', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const setup = await billedThenReplaced({
          termDays: 65,
          fundedAt: new Date(Date.UTC(2026, 10, 2, 12)),
          givers: [
            { id: WALLET_GIVER, sats: 65, wallet: true, sparkPubkey: PINNED.oldSparkPubkey },
          ],
        });
        const { app, messages, clock, net } = setup;
        expect(setup.old).toHaveLength(REPAYMENT_BILLS_MAX);
        // Five more old bills, for the days the first call left out.
        for (let day = 60; day < 65; day += 1) {
          await messages.recordInvoiceAttempt({
            ...openPartAttempt(1, 1n, 1n, new Date(MONDAY)),
            lightningAddress: `giver0@${LNURL_SERVER.host}`,
            pr: billPr(1000 + day, 1),
            paymentHash: billHash(1000 + day),
            description: repaymentDescription(day, WALLET_GIVER),
          });
        }
        // Every answer takes 0.7 s of the clock: ten answers use up the 6 s.
        net.verifyReply = () => {
          clock.now += 700;
          return Response.json({ status: 'OK', settled: false });
        };
        expect((await due(app)).map((bill) => bill.dayIndex)).toEqual(
          Array.from({ length: 10 }, (_, day) => day),
        );
        expect(net.verified).toHaveLength(10);

        // The next request asks about the rest, 55 of them.
        net.verifyReply = null;
        net.verified = [];
        clock.now += 60_000;
        expect(await due(app)).toHaveLength(REPAYMENT_BILLS_MAX);
        expect(net.verified).toHaveLength(55);
        expect(await storedUnpaid(messages)).toHaveLength(65);
        warn.mockRestore();

        const more = await billedThenReplaced({
          termDays: 65,
          fundedAt: new Date(Date.UTC(2026, 10, 2, 12)),
          givers: [
            { id: WALLET_GIVER, sats: 65, wallet: true, sparkPubkey: PINNED.oldSparkPubkey },
          ],
        });
        for (let day = 60; day < 65; day += 1) {
          await more.messages.recordInvoiceAttempt({
            ...openPartAttempt(1, 1n, 1n, new Date(MONDAY)),
            lightningAddress: `giver0@${LNURL_SERVER.host}`,
            pr: billPr(1000 + day, 1),
            paymentHash: billHash(1000 + day),
            description: repaymentDescription(day, WALLET_GIVER),
          });
        }
        expect(await due(more.app)).toHaveLength(REPAYMENT_BILLS_MAX);
        expect(more.net.verified).toHaveLength(60);
      });
    });

    it('mints nothing when the reallocation after a refusal reaches a held share', async () => {
      await withBills(async () => {
        const THIRD = '77777777-7777-4777-8777-777777777777';
        // Plan order is by size: giver1, giver2, and last giver0 with the old wallet.
        const { app, net, old } = await billedThenReplaced({
          now: SUNDAY,
          termDays: 1,
          givers: [
            { id: WALLET_GIVER, sats: 300, wallet: true, sparkPubkey: PINNED.oldSparkPubkey },
            { id: NO_WALLET, sats: 400, wallet: true },
            { id: THIRD, sats: 350, wallet: true },
          ],
        });
        expect(old.map((bill) => bill.amountSats)).toEqual([400, 350, 300]);
        net.sparkStatus.set(old[2]?.sparkInvoice as string, 1);
        net.refused = 'giver1';

        // 400 fits giver1 alone; the reallocation needs giver2 and the held giver0.
        const held = await payAmount(app, '400');
        expect(held.status).toBe(409);
        expect(await held.json()).toEqual(OPEN_PAYMENT);
        expect(net.minted).toBe(3);

        // An amount whose reallocation ends at giver2 is billed.
        const paid = await payAmount(app, '350');
        expect(paid.status).toBe(200);
        expect(await paid.json()).toMatchObject({
          bills: [{ recipientAccountId: THIRD, amountSats: 350, pr: billPr(4, 350) }],
        });
      });
    });

    it('asks nobody when the debt cannot be computed', async () => {
      await withBills(async () => {
        const { app, messages, net } = await billedThenReplaced({ now: SUNDAY });
        const row = (await messages.getById(CREDIT))!;
        vi.spyOn(messages, 'getById').mockResolvedValue({
          ...row,
          goalCurrency: 'USD',
          goalAmount: null,
        });
        expect((await post(app, DUE)).status).toBe(503);
        expect([net.verified.length, net.operatorCalls]).toEqual([0, 0]);
      });
    });

    it('bills the current wallet once the old bills expired and are known to be unpaid', async () => {
      await withBills(async () => {
        const { app, net, sparkStore, old } = await billedThenReplaced();
        expect(old.map((bill) => bill.pr)).toEqual([billPr(1, 150), billPr(2, 150)]);

        const fresh = await due(app);
        expect(fresh.map((bill) => [bill.dayIndex, bill.pr])).toEqual([
          [0, billPr(3, 150)],
          [1, billPr(4, 150)],
        ]);
        expect(net.verified.sort()).toEqual([billHash(1), billHash(2)]);
        const rows = await sparkStore.listByPaymentHashes([1, 2, 3, 4].map(billHash));
        expect(rows.map((row) => row.receiverPubkey)).toEqual([
          PINNED.oldSparkPubkey,
          PINNED.oldSparkPubkey,
          PINNED.newSparkPubkey,
          PINNED.newSparkPubkey,
        ]);

        // Every way to pay hands the new bills out again and mints no third one.
        expect(await due(app)).toEqual(fresh);
        expect(await (await post(app, SINGLE)).json()).toMatchObject({ pr: billPr(3, 150) });
        expect(await (await payAmount(app, '150')).json()).toMatchObject({
          bills: [{ dayIndex: 0, pr: billPr(3, 150) }],
        });
        expect(net.minted).toBe(4);
      });
    });

    it('holds a paid old bill back until the worker credited it once, and keeps the later day payable', async () => {
      await withBills(async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const setup = await billedThenReplaced();
        const { app, messages, clock, net, sparkStore, old } = setup;
        const paid = old[0]?.sparkInvoice as string;
        net.sparkStatus.set(paid, 2);
        clock.now += 3 * 60 * 60_000;

        // Neither pay route bills the paid share a second time.
        expect(await (await post(app, SINGLE)).json()).toEqual(OPEN_PAYMENT);
        const amount = await payAmount(app, '200');
        expect(amount.status).toBe(409);
        expect(await amount.json()).toEqual(OPEN_PAYMENT);
        expect(net.minted).toBe(2);
        expect((await due(app)).map((bill) => [bill.dayIndex, bill.pr])).toEqual([
          [1, billPr(3, 150)],
        ]);

        // The old row is watched again, so the worker credits the payment.
        await tick(setup);
        await tick(setup);
        expect(
          (await messages.listRepayments(CREDIT)).map((row) => [row.dayIndex, row.dueSats]),
        ).toEqual([[0, 150]]);
        expect((await sparkStore.listByPaymentHashes([billHash(1)]))[0]?.status).toBe('settled');

        expect((await due(app)).map((bill) => bill.pr)).toEqual([billPr(3, 150)]);
        expect(await (await post(app, SINGLE)).json()).toMatchObject({ pr: billPr(3, 150) });
        expect(net.minted).toBe(3);
        vi.restoreAllMocks();
      });
    });

    it('bills no share again while its old bill may be paid', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const cases: [string, number, (net: Network, invoice: string) => void, boolean?][] = [
          ['finalized', 409, (net, invoice) => net.sparkStatus.set(invoice, 2)],
          ['pending', 409, (net, invoice) => net.sparkStatus.set(invoice, 1)],
          ['mismatched', 409, (net, invoice) => net.sparkStatus.set(invoice, 5)],
          ['returned', 200, (net, invoice) => net.sparkStatus.set(invoice, 4)],
          ['coordinator down', 409, (net) => (net.operatorDown = true)],
          ['no coordinator', 409, () => undefined, false],
          ['paid over Lightning', 409, (net) => net.settled.add(billHash(1))],
          ['LNURL server down', 409, (net) => (net.lnurlDown = true)],
        ];
        for (const [name, status, arrange, operator] of cases) {
          const { app, net, old } = await billedThenReplaced({
            now: SUNDAY,
            operator: operator ?? true,
          });
          expect(old, name).toHaveLength(1);
          arrange(net, old[0]?.sparkInvoice as string);
          const res = await post(app, DUE);
          expect(res.status, name).toBe(status);
          if (status === 409) {
            expect(await res.json(), name).toEqual(OPEN_PAYMENT);
          }
          expect(net.minted, name).toBe(status === 409 ? 1 : 2);
        }
        expect(
          warn.mock.calls.some((call) =>
            String(call[0]).includes('repayment.replaced_wallet_bill.open'),
          ),
        ).toBe(true);
        warn.mockRestore();
      });
    });

    it('counts an old bill as unpaid only when the LNURL server says so explicitly', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const cases: [string, number, () => Response][] = [
          ['settled false', 200, () => Response.json({ settled: false })],
          ['error body', 409, () => Response.json({ status: 'ERROR', reason: 'Not found' })],
          ['error with settled', 409, () => Response.json({ status: 'ERROR', settled: false })],
          ['no settled field', 409, () => Response.json({ status: 'OK' })],
          ['settled as text', 409, () => Response.json({ status: 'OK', settled: 'false' })],
          ['null body', 409, () => Response.json(null)],
          ['no JSON', 409, () => new Response('<html>')],
          [
            'unknown hash',
            409,
            () => Response.json({ status: 'ERROR', reason: 'Not found' }, { status: 404 }),
          ],
          ['404 with settled', 409, () => Response.json({ settled: false }, { status: 404 })],
        ];
        for (const [name, status, reply] of cases) {
          const { app, net } = await billedThenReplaced({ now: SUNDAY });
          net.verifyReply = reply;
          const res = await post(app, DUE);
          expect(res.status, name).toBe(status);
          if (status === 409) {
            expect(await res.json(), name).toEqual(OPEN_PAYMENT);
          }
          expect(net.verified, name).toEqual([billHash(1)]);
          expect(net.minted, name).toBe(status === 409 ? 1 : 2);
        }
        warn.mockRestore();
      });
    });

    it('bills a share again when its old bill expired and is known to be unpaid', async () => {
      await withBills(async () => {
        for (const sparkStatus of [0, 4]) {
          const { app, clock, net, old } = await billedThenReplaced({ now: SUNDAY, termDays: 1 });
          expect(old.map((bill) => bill.pr)).toEqual([billPr(1, 300)]);
          net.sparkStatus.set(old[0]?.sparkInvoice as string, sparkStatus);
          // The bill is payable for one hour.
          clock.now += 3 * 24 * 60 * 60_000;
          expect((await due(app)).map((bill) => bill.pr)).toEqual([billPr(2, 300)]);
          expect(net.verified).toEqual([billHash(1)]);
        }
      });
    });

    it('holds a share after its old bill expired until the operator settles the bill', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const cases: [string, (net: Network, invoice: string) => void][] = [
          ['paid over Lightning', (net) => net.settled.add(billHash(1))],
          ['mismatched', (net, invoice) => net.sparkStatus.set(invoice, 5)],
          ['unknown status', (net, invoice) => net.sparkStatus.set(invoice, 99)],
        ];
        for (const [name, arrange] of cases) {
          const { app, auth, messages, clock, net, old } = await billedThenReplaced({
            now: SUNDAY,
            termDays: 1,
          });
          arrange(net, old[0]?.sparkInvoice as string);
          for (let day = 0; day < 3; day += 1) {
            clock.now += 24 * 60 * 60_000;
            const res = await post(app, DUE);
            expect(res.status, name).toBe(409);
            expect(await res.json(), name).toEqual(OPEN_PAYMENT);
          }
          expect(net.minted, name).toBe(1);

          expect(
            await settleInvoiceManually({
              store: messages,
              auth,
              now: () => clock.now,
              paymentHash: billHash(1),
              note: 'the giver confirmed the payment to the old wallet',
              fetchImpl: net.fetchImpl,
              lnurlServer: LNURL_SERVER,
            }),
            name,
          ).toMatchObject({ ok: true });
          expect(
            (await messages.listRepayments(CREDIT)).map((row) => [row.dayIndex, row.dueSats]),
            name,
          ).toEqual([[0, 300]]);
          // The share is paid, so no request bills it again.
          expect(await (await post(app, DUE)).json(), name).not.toEqual(OPEN_PAYMENT);
          expect(net.minted, name).toBe(1);
        }
        warn.mockRestore();
      });
    });

    it('reads each giver once per request on the read routes', async () => {
      await withBills(async () => {
        for (const spark of [true, false]) {
          const { app, auth, messages } = await billedThenReplaced({ spark });
          await addFundedLoan(messages, {
            id: '66666666-6666-4666-8666-666666666666',
            sats: 100,
            fundedAt: new Date(Date.UTC(2027, 1, 27, 12)),
            termDays: 2,
            accountId: AUTHOR,
            name: 'Ada',
            goalCurrency: null,
            goalAmount: null,
            fiatAmount: null,
          });
          const accounts = vi.spyOn(auth, 'getAccount');
          const wallets = vi.spyOn(auth, 'listPreviousWallets');
          const giverReads = (): number =>
            accounts.mock.calls.filter(([id]) => id === WALLET_GIVER).length;

          const listed = await loans(app);
          expect(listed.status).toBe(200);
          expect(((await listed.json()) as { loans: unknown[] }).loans).toHaveLength(2);
          expect(giverReads()).toBe(1);
          expect(wallets).toHaveBeenCalledTimes(spark ? 0 : 1);

          accounts.mockClear();
          wallets.mockClear();
          expect((await app.request(SINGLE)).status).toBe(200);
          expect(giverReads()).toBe(1);
          expect(wallets).toHaveBeenCalledTimes(spark ? 0 : 1);
        }
      });
    });

    it('stops asking an LNURL server that does not answer and still bills later days', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { app, net, old } = await billedThenReplaced({
          termDays: 65,
          fundedAt: new Date(Date.UTC(2026, 10, 2, 12)),
          givers: [
            { id: WALLET_GIVER, sats: 65, wallet: true, sparkPubkey: PINNED.oldSparkPubkey },
          ],
        });
        expect(old).toHaveLength(REPAYMENT_BILLS_MAX);
        net.lnurlDown = true;
        expect((await due(app)).map((bill) => bill.dayIndex)).toEqual([60, 61, 62, 63, 64]);
        expect(net.verified).toHaveLength(10);
        warn.mockRestore();
      });
    });

    it('uses the replacement time for a bill without a Spark invoice', async () => {
      await withBills(async () => {
        const { app, net, old } = await billedThenReplaced({ spark: false, now: SUNDAY });
        expect(old.map((bill) => bill.sparkInvoice)).toEqual([null]);
        const fresh = await due(app);
        expect(fresh.map((bill) => bill.pr)).toEqual([billPr(2, 150)]);
        // Issued after the replacement, so it is handed out again.
        expect(await due(app)).toEqual(fresh);
        expect(net.minted).toBe(2);
      });
    });

    it('waits for a bill without a payment hash until it expired', async () => {
      await withBills(async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { app, messages, clock, net } = await billedThenReplaced({
          now: SUNDAY,
          expired: false,
        });
        await messages.recordInvoiceAttempt({
          ...openPartAttempt(150, 1n, 1n, new Date(SUNDAY)),
          // Does not decode, so it has no payment hash and expires after one hour.
          pr: 'lnbcundecodable',
          description: repaymentDescription(0, WALLET_GIVER),
        });
        clock.now = SUNDAY + 69 * 60_000;
        expect((await post(app, DUE)).status).toBe(409);
        expect(net.minted).toBe(1);
        clock.now = SUNDAY + 70 * 60_000;
        expect((await due(app)).map((bill) => bill.pr)).toEqual([billPr(2, 150)]);
        warn.mockRestore();
      });
    });
  });
});

describe('DELETE /messages/:id on a credit', () => {
  const OTHER = '66666666-6666-4666-8666-666666666666';

  async function staffCredit(
    options?: Parameters<typeof readyCredit>[0],
  ): Promise<Awaited<ReturnType<typeof readyCredit>>> {
    const ready = await readyCredit(options);
    const account = await ready.auth.getAccount('acc');
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ready.auth.updateAccount({ ...account, role: 'founder' });
    return ready;
  }

  async function del(app: Hono, id: string): Promise<Response> {
    return app.request(`/messages/${id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer acc' },
    });
  }

  it('refuses a funded credit with an unpaid share, even for the founder', async () => {
    const { app, messages } = await staffCredit();
    const res = await del(app, CREDIT);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'An open credit cannot be deleted' });
    expect((await messages.getById(CREDIT))?.deletedAt).toBeNull();
  });

  it('refuses a repaid credit that still holds sats without a giver account', async () => {
    const { app, messages } = await staffCredit();
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      dueSats: 21,
      paidAt: new Date(now()),
    });
    await messages.recordZapReceipt('r-later', CREDIT, 5, null);
    expect((await del(app, CREDIT)).status).toBe(409);
  });

  it('refuses a repaid credit when a receipt is assigned to a giver between the reads', async () => {
    const { app, messages } = await staffCredit();
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      dueSats: 21,
      paidAt: new Date(now()),
    });
    await messages.recordZapReceipt('r-late', CREDIT, 5, null);
    let assigned = false;
    const assignAfterFirstRead = async <T>(read: Promise<T>): Promise<T> => {
      const value = await read;
      if (!assigned) {
        assigned = true;
        await messages.updateZapReceiptGift('r-late', { payerAccountId: 'acc' });
      }
      return value;
    };
    const listCreditPayers = messages.listCreditPayers.bind(messages);
    const sumUnassignedCreditSats = messages.sumUnassignedCreditSats.bind(messages);
    messages.listCreditPayers = (id) => assignAfterFirstRead(listCreditPayers(id));
    messages.sumUnassignedCreditSats = (id) => assignAfterFirstRead(sumUnassignedCreditSats(id));
    expect((await del(app, CREDIT)).status).toBe(409);
    expect(assigned).toBe(true);
  });

  it('refuses a funded credit whose plan has no payable share', async () => {
    const { app } = await staffCredit({ goalCurrency: 'USD', goalAmount: '0.00' });
    expect((await del(app, CREDIT)).status).toBe(409);
  });

  it('hides a credit once every share is repaid', async () => {
    const { app, messages } = await staffCredit();
    await messages.markRepaymentPaid({
      messageId: CREDIT,
      dayIndex: 0,
      recipientAccountId: GIVER,
      dueSats: 21,
      paidAt: new Date(now()),
    });
    expect((await del(app, CREDIT)).status).toBe(204);
    expect((await messages.getById(CREDIT))?.deletedAt).toBeInstanceOf(Date);
  });

  it('keeps returning 204 for an open credit that is already hidden', async () => {
    const { app, messages } = await staffCredit();
    const at = new Date(Date.UTC(2026, 8, 27));
    expect(await messages.markDeleted(CREDIT, at, 'acc')).toBe(true);
    expect((await del(app, CREDIT)).status).toBe(204);
    expect((await messages.getById(CREDIT))?.deletedAt?.getTime()).toBe(at.getTime());
  });

  it('refuses a credit that received sats but never filled', async () => {
    const { app } = await staffCredit({ fundedAt: null });
    expect((await del(app, CREDIT)).status).toBe(409);
  });

  it('refuses a funded credit without a term', async () => {
    const { app } = await staffCredit({ termDays: null });
    expect((await del(app, CREDIT)).status).toBe(409);
  });

  it('refuses a funded credit whose debt cannot be priced', async () => {
    const { app } = await staffCredit({ goalCurrency: 'USD', goalAmount: null });
    expect((await del(app, CREDIT)).status).toBe(409);
  });

  it('refuses a funded credit paid only by zaps without an account', async () => {
    const { app, messages } = await staffCredit();
    await messages.create({
      id: OTHER,
      accountId: 'acc',
      name: 'Ada',
      text: 'external only',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 21,
      goalSats: 21,
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: new Date(Date.UTC(2026, 8, 26, 12)),
    });
    await messages.recordZapReceipt('r-ext', OTHER, 21, null);
    expect((await del(app, OTHER)).status).toBe(409);
  });

  async function emptyCredit(messages: InMemoryMessageStore): Promise<void> {
    await messages.create({
      id: OTHER,
      accountId: 'acc',
      name: 'Ada',
      text: 'empty ask',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 0,
      goalSats: 1000,
      goalRepayable: true,
      goalTermDays: 10,
    });
  }

  it('refuses when sats arrive between the check and the hide', async () => {
    const { app, messages } = await staffCredit();
    await emptyCredit(messages);
    const markDeleted = messages.markDeleted.bind(messages);
    messages.markDeleted = async (id, at, by, expectedSats) => {
      await messages.addSats(id, 5, null);
      return markDeleted(id, at, by, expectedSats);
    };
    const res = await del(app, OTHER);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'An open credit cannot be deleted' });
    expect((await messages.getById(OTHER))?.deletedAt).toBeNull();
  });

  it('returns 204 when another hide lands between the check and the hide', async () => {
    const { app, messages } = await staffCredit();
    await emptyCredit(messages);
    const markDeleted = messages.markDeleted.bind(messages);
    messages.markDeleted = async (id, at, by, expectedSats) => {
      await markDeleted(id, new Date(1), 'other');
      return markDeleted(id, at, by, expectedSats);
    };
    expect((await del(app, OTHER)).status).toBe(204);
    expect((await messages.getById(OTHER))?.deletedBy).toBe('other');
  });

  it('returns 404 when the credit disappears between the check and the hide', async () => {
    const { app, messages } = await staffCredit();
    await emptyCredit(messages);
    const markDeleted = messages.markDeleted.bind(messages);
    messages.markDeleted = async (id, at, by, expectedSats) => {
      await messages.deleteById(id);
      return markDeleted(id, at, by, expectedSats);
    };
    expect((await del(app, OTHER)).status).toBe(404);
  });

  it('hides a credit that never received sats', async () => {
    const { app, messages } = await staffCredit();
    await messages.create({
      id: OTHER,
      accountId: 'acc',
      name: 'Ada',
      text: 'empty ask',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 0,
      goalSats: 1000,
      goalRepayable: true,
      goalTermDays: 10,
    });
    expect((await del(app, OTHER)).status).toBe(204);
  });
});
