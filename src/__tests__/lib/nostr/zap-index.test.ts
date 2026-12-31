import { createHash } from 'node:crypto';
import { describe, expect, it, vi, type MockInstance } from 'vitest';
import { InMemoryAuthStore, type Account } from '@/lib/auth/store';
import { decodeBolt11, inspectBolt11 } from '@/lib/bolt11';
import type { SqlClient } from '@/lib/auth/sql';
import {
  parseRepaymentDescription,
  payerDebtUnits,
  repaymentDescription,
  repaymentPartDescription,
} from '@/lib/credit-repayment';
import type { SpotRates } from '@/lib/fx-spot';
import type { FxSpotStore } from '@/lib/fx-spot-store';
import type { FiatAmounts } from '@/lib/money';
import { LN_ADDRESS_CACHE_TTL_MS } from '@/lib/config';
import type { FetchFn } from '@/lib/lnurlp';
import { unsignedConversationDefaults } from '@/lib/conversation';
import {
  MESSAGE_LIST_LIMIT,
  MESSAGE_MAX_LENGTH,
  unsignedNostrDefaults,
  type MessageRow,
} from '@/lib/message';
import { InMemoryConversationStore } from '@/lib/conversation-store';
import { InMemoryFundingStore } from '@/lib/funding-store';
import {
  InMemoryMessageStore,
  PostgresMessageStore,
  type MessageFeedQuery,
  type MessageInvoiceAttempt,
  type MessageListRow,
  type MessageStore,
  type UnattributedIndexedReceipt,
  type ZapIngestRow,
  type ZapReceiptGiftRow,
  type ZapReceiptGiftState,
} from '@/lib/message-store';
import { InMemoryNotificationStore } from '@/lib/notification-store';
import { verifiedExternalZapRequest } from '@/lib/nostr/external';
import type { NostrEventFrame } from '@/lib/nostr/query';
import { RecordingQuerier } from '@/lib/nostr/query';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import {
  backfillZapPayments,
  backfillExternalZappers,
  indexOpenZapReceipts,
  indexZapReceipt,
  ingestZapReceipt,
  manualReceiptIdForPaymentHash,
  settleInvoiceManually,
} from '@/lib/nostr/zap-index';
import { PostRateLimiter, REPLY_POST_CAPS } from '@/lib/nostr/rate-limit';
import { InMemoryPushStore } from '@/lib/push-store';
import { InMemoryFiatStore } from '@/lib/usd-fiat-store';
import type { LnurlServerConfig } from '@/lib/config';
import { buildZapReceipt, zapReceiptSecretKey } from '@/lib/nostr/zap-receipt';
import {
  PINNED,
  RECOVERY_USERNAME,
  replacePinnedWallet,
  seedPinnedAccount,
  storeRecoveryShare,
} from '@/__tests__/helpers/recovery';
import { LNURL_SERVER } from '@/__tests__/helpers/wallet-lnurl';

vi.mock('@/lib/bolt11', () => ({
  decodeBolt11: vi.fn(),
  inspectBolt11: vi.fn(),
}));

vi.mock('@/lib/nostr/external', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/nostr/external')>();
  return {
    ...actual,
    verifiedExternalZapRequest: vi.fn(actual.verifiedExternalZapRequest),
  };
});

const mockedDecode = vi.mocked(decodeBolt11);
const mockedInspect = vi.mocked(inspectBolt11);
const mockedVerifiedExternalZapRequest = vi.mocked(verifiedExternalZapRequest);

const NOTE_EVENT_ID = 'ee'.repeat(32);
const PROVIDER_PUBKEY = 'aa'.repeat(32);
const URLS = ['wss://relay.example'] as const;

/** Distinct 64-hex view key derived from an account id (multi-account tests). */
function viewKeyFor(accountId: string): string {
  const hex = [...accountId].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  return (hex + '0'.repeat(64)).slice(0, 64);
}

/** Seed one signed forum row and optional author account. */
async function seedStore(args: {
  store: InMemoryMessageStore;
  auth: InMemoryAuthStore;
  accountId: string;
  eventId?: string | null;
  /**
   * Author's receiving address: its local part becomes the username of a
   * verified wallet (default `seed`). `null` or blank → no verified wallet.
   */
  lightningAddress?: string | null;
  messageId?: string;
  createAccount?: boolean;
  repayable?: boolean;
}): Promise<string> {
  const messageId = args.messageId ?? `m-${args.accountId}`;
  if (args.createAccount !== false) {
    const address =
      args.lightningAddress === undefined ? 'seed@example.com' : args.lightningAddress;
    const username = address === null ? '' : (address.trim().split('@')[0] ?? '').toLowerCase();
    await args.auth.createAccount({
      id: args.accountId,
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      ...(username === '' ? {} : { username, walletRequired: true }),
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor(args.accountId),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    if (username !== '') {
      await verifyWallet(args.auth, args.accountId, username);
    }
  }
  await args.store.create({
    id: messageId,
    accountId: args.accountId,
    name: 'Ada',
    text: 'hi',
    createdAt: new Date('2026-08-28T00:00:00.000Z'),
    hasPhoto: false,
    ...unsignedNostrDefaults(),
    eventId: args.eventId === undefined ? NOTE_EVENT_ID : args.eventId,
    ...(args.repayable === true ? { goalSats: 100, goalRepayable: true, goalTermDays: 1 } : {}),
  });
  return messageId;
}

/** Claim and verify a wallet key derived from the account id (once). */
async function verifyWallet(
  auth: InMemoryAuthStore,
  accountId: string,
  username: string,
): Promise<void> {
  if (typeof (await auth.getAccount(accountId))?.sparkPubkeyVerifiedAt === 'number') {
    return;
  }
  const key = `02${createHash('sha256').update(accountId).digest('hex')}`;
  await auth.claimSparkPubkey(accountId, key);
  if (!(await auth.markSparkPubkeyVerified(accountId, key, username, 1))) {
    throw new Error(`wallet not verified for ${accountId}`);
  }
}

/** LNURL-pay metadata fetch returning a zap-capable provider pubkey. */
function lnurlFetch(nostrPubkey: string): FetchFn {
  return async () =>
    new Response(
      JSON.stringify({
        callback: 'https://example.com/lnurlp/callback',
        minSendable: 1000,
        maxSendable: 10_000_000,
        allowsNostr: true,
        nostrPubkey,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
}

/** Always-failing fetch (HTTP 500). */
function failFetch(): FetchFn {
  return async () => new Response('{}', { status: 500 });
}

/** Ingest helper: skip real schnorr checks in unit tests. */
async function ingest(
  args: Parameters<typeof indexOpenZapReceipts>[0],
): ReturnType<typeof indexOpenZapReceipts> {
  return indexOpenZapReceipts({
    verifyReceipt: () => true,
    lnurlServer: LNURL_SERVER,
    ...args,
  });
}

/** Build one historical indexed-ingest fixture. */
function indexedZapIngest(args: {
  id: string;
  receiptId: string;
  createdAt: string;
  bolt11?: string;
}): ZapIngestRow {
  return {
    id: args.id,
    createdAt: new Date(args.createdAt),
    receiptId: args.receiptId,
    noteEventId: NOTE_EVENT_ID,
    messageId: 'legacy-message',
    outcome: 'indexed',
    reason: null,
    amountSats: 21,
    receiptPubkey: PROVIDER_PUBKEY,
    receipt: {
      id: args.receiptId,
      tags: args.bolt11 === undefined ? [] : [['bolt11', args.bolt11]],
    },
  };
}

/** Parse structured operator events emitted through console.warn. */
function loggedEvents(warn: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((call) => call[0])
    .filter((value): value is string => typeof value === 'string' && value.startsWith('{'))
    .map((value) => JSON.parse(value) as Record<string, unknown>);
}

/** Build a signed external zap request and its receipt frame. */
function externalZapFixture(args: {
  receiptId: string;
  bolt11: string;
  noteEventId?: string;
  requestNoteEventId?: string;
  amount?: string;
  content?: string;
  createdAt?: number;
  secret?: Uint8Array;
  /** Signed 9734 JSON to embed verbatim — a replay copies the request byte for byte. */
  description?: string;
}): {
  pubkey: string;
  requestId: string;
  description: string;
  descriptionHash: string;
  receipt: NostrEventFrame;
} {
  const secret = args.secret ?? generateSecretKey();
  const request = finalizeEvent(
    {
      kind: 9734,
      created_at: 1_700_000_000,
      tags: [
        ['e', args.requestNoteEventId ?? args.noteEventId ?? NOTE_EVENT_ID],
        ['amount', args.amount ?? '21000'],
      ],
      content: args.content ?? 'external gift',
    },
    secret,
  );
  const copied =
    args.description === undefined
      ? undefined
      : (JSON.parse(args.description) as { id: string; pubkey: string });
  const description = args.description ?? JSON.stringify(request);
  return {
    pubkey: copied?.pubkey ?? request.pubkey,
    requestId: copied?.id ?? request.id,
    description,
    descriptionHash: createHash('sha256').update(description).digest('hex'),
    receipt: {
      id: args.receiptId,
      pubkey: PROVIDER_PUBKEY,
      kind: 9735,
      tags: [
        ['e', args.noteEventId ?? NOTE_EVENT_ID],
        ['bolt11', args.bolt11],
        ['description', description],
      ],
      created_at: args.createdAt ?? 1_700_000_100,
      content: '',
      sig: 'ff'.repeat(32),
    },
  };
}

/** Store override for focused historical-frame backfill cases. */
class BackfillRowsStore extends InMemoryMessageStore {
  readonly backfillCalls: Array<{
    limit: number;
    before: { createdAt: Date; eventId: string } | undefined;
  }> = [];
  readonly returnedReceiptIds: string[] = [];

  constructor(readonly backfillRows: UnattributedIndexedReceipt[]) {
    super();
  }

  override listUnattributedIndexedReceipts(
    limit: number,
    before?: { createdAt: Date; eventId: string },
  ): ReturnType<InMemoryMessageStore['listUnattributedIndexedReceipts']> {
    this.backfillCalls.push({
      limit,
      before:
        before === undefined
          ? undefined
          : { createdAt: new Date(before.createdAt.getTime()), eventId: before.eventId },
    });
    const sorted = [...this.backfillRows].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.receiptEventId.localeCompare(a.receiptEventId);
    });
    const candidates =
      before === undefined
        ? sorted
        : sorted.filter((row) => {
            const byTime = row.createdAt.getTime() - before.createdAt.getTime();
            return (
              byTime < 0 || (byTime === 0 && row.receiptEventId.localeCompare(before.eventId) < 0)
            );
          });
    const page = candidates.slice(0, limit);
    this.returnedReceiptIds.push(...page.map((row) => row.receiptEventId));
    return Promise.resolve(page);
  }
}

/** Paging store that simulates another worker attributing a seen receipt between pages. */
class BetweenPagesAttributionStore extends BackfillRowsStore {
  #attributed = false;

  override listUnattributedIndexedReceipts(
    limit: number,
    before?: { createdAt: Date; eventId: string },
  ): ReturnType<InMemoryMessageStore['listUnattributedIndexedReceipts']> {
    if (before !== undefined && !this.#attributed) {
      const index = this.backfillRows.findIndex(
        (row) => row.receiptEventId === 'zz-attributed-between-pages',
      );
      if (index >= 0) {
        this.backfillRows.splice(index, 1);
      }
      this.#attributed = true;
    }
    return super.listUnattributedIndexedReceipts(limit, before);
  }
}

/** Historical indexed receipt row with deterministic defaults. */
function backfillRow(
  receiptEventId: string,
  receipt: Record<string, unknown>,
  messageId = 'backfill-skip-parent',
): UnattributedIndexedReceipt {
  return {
    receiptEventId,
    messageId,
    sats: 21,
    createdAt: new Date('2026-09-18T10:00:00.000Z'),
    receipt,
  };
}

/** Store whose final receipt-to-gift link can fail after attribution. */
class GiftLinkFailureStore extends InMemoryMessageStore {
  failGiftLinks = true;

  override updateZapReceiptGift(
    ...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>
  ): ReturnType<InMemoryMessageStore['updateZapReceiptGift']> {
    if (this.failGiftLinks && args[1].giftReplyId !== undefined) {
      return Promise.reject(new Error('link failed'));
    }
    return super.updateZapReceiptGift(...args);
  }
}

/** Prepare a member zap whose deterministic reply link remains pending. */
async function memberGiftRetryFixture(
  slug: string,
  paymentHash: string,
): Promise<{
  store: GiftLinkFailureStore;
  auth: InMemoryAuthStore;
  parentId: string;
  payerId: string;
  receiptId: string;
  querier: RecordingQuerier;
}> {
  const store = new GiftLinkFailureStore();
  const auth = new InMemoryAuthStore();
  const authorId = `${slug}-author`;
  const payerId = `${slug}-payer`;
  const parentId = await seedStore({
    store,
    auth,
    accountId: authorId,
    lightningAddress: `${slug}-author@example.com`,
    messageId: `${slug}-parent`,
  });
  await auth.createAccount({
    id: payerId,
    linkingKey: null,
    role: 'basis',
    name: 'Retry Payer',
    location: null,
    forumLawsDismissed: false,
    viewKey: viewKeyFor(payerId),
    createdAt: 2,
    rulesAgreedAt: null,
  });
  const bolt11 = `lnbc-${slug}`;
  await store.recordInvoiceAttempt({
    id: `${slug}-invoice`,
    createdAt: new Date('2026-09-18T10:00:00.000Z'),
    messageId: parentId,
    payerAccountId: payerId,
    authorAccountId: authorId,
    amountSats: 21,
    lightningAddress: `${slug}-author@example.com`,
    zapRequest: { content: `${slug} gift` },
    result: 'ok',
    httpStatus: 200,
    pr: bolt11,
    paymentHash,
    description: null,
    descriptionHash: null,
    isNip57Invoice: true,
    lnurlResponse: null,
  });
  const receiptId = `${slug}-receipt`;
  const querier = new RecordingQuerier();
  querier.events = [
    {
      id: receiptId,
      pubkey: PROVIDER_PUBKEY,
      kind: 9735,
      tags: [
        ['e', NOTE_EVENT_ID],
        ['bolt11', bolt11],
      ],
    },
  ];
  mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
  mockedInspect.mockReturnValue(null);
  return { store, auth, parentId, payerId, receiptId, querier };
}

/** Prepare a strictly verified external zap for retry-path tests. */
async function externalGiftRetryFixture(
  store: InMemoryMessageStore,
  slug: string,
  paymentHash: string,
): Promise<{
  auth: InMemoryAuthStore;
  parentId: string;
  fixture: ReturnType<typeof externalZapFixture>;
  querier: RecordingQuerier;
}> {
  const auth = new InMemoryAuthStore();
  const parentId = await seedStore({
    store,
    auth,
    accountId: `${slug}-author`,
    lightningAddress: `${slug}-author@example.com`,
    messageId: `${slug}-parent`,
  });
  const fixture = externalZapFixture({
    receiptId: `${slug}-receipt`,
    bolt11: `lnbc-${slug}`,
    content: `${slug} gift`,
  });
  mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
  mockedInspect.mockReturnValue({
    paymentHash,
    amountMsat: 21_000,
    description: null,
    descriptionHash: fixture.descriptionHash,
    expirySeconds: null,
  });
  const querier = new RecordingQuerier();
  querier.events = [fixture.receipt];
  return { auth, parentId, fixture, querier };
}

/** Seed one successful forum invoice for manual-settle tests. */
async function seedManualInvoice(
  store: InMemoryMessageStore,
  paymentHash: string,
  overrides: Partial<MessageInvoiceAttempt> = {},
): Promise<void> {
  const repayment = parseRepaymentDescription(overrides.description ?? null);
  await store.recordInvoiceAttempt({
    id: `manual-invoice-${paymentHash.slice(0, 4)}`,
    createdAt: new Date('2026-09-18T11:00:00.000Z'),
    messageId: 'manual-message',
    payerAccountId: 'manual-payer',
    authorAccountId: repayment?.recipientAccountId ?? 'manual-author',
    amountSats: 210_000,
    lightningAddress: 'author@example.com',
    zapRequest: { content: 'manual gift' },
    result: 'ok',
    httpStatus: 200,
    pr: 'lnbc-manual',
    paymentHash,
    description: null,
    descriptionHash: null,
    isNip57Invoice: true,
    lnurlResponse: null,
    ...overrides,
  });
}

describe('backfillZapPayments', () => {
  it('logs an empty completed pass', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(backfillZapPayments(new InMemoryMessageStore())).resolves.toBe(0);
    expect(loggedEvents(warn)).toEqual([
      expect.objectContaining({ event: 'nostr.zap.backfill.done', claimed: 0, total: 0 }),
    ]);
    warn.mockRestore();
  });

  it('skips an indexed ingest without a payment hash', async () => {
    const store = new InMemoryMessageStore();
    await store.recordZapIngest(
      indexedZapIngest({
        id: 'hashless-ingest',
        receiptId: 'hashless-receipt',
        createdAt: '2026-09-18T10:00:00.000Z',
      }),
    );
    const claim = vi.spyOn(store, 'claimZapPayment');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(backfillZapPayments(store)).resolves.toBe(0);
    expect(claim).not.toHaveBeenCalled();
    expect(loggedEvents(warn)).toEqual([
      expect.objectContaining({ event: 'nostr.zap.backfill.done', claimed: 0, total: 1 }),
    ]);
    warn.mockRestore();
  });

  it('gives a shared hash to the oldest indexed receipt and logs the newer conflict', async () => {
    const store = new InMemoryMessageStore();
    const paymentHash = '21'.repeat(32);
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await store.recordZapIngest(
      indexedZapIngest({
        id: 'older-ingest',
        receiptId: 'older-receipt',
        createdAt: '2026-09-18T10:00:00.000Z',
        bolt11: 'lnbc-shared-old',
      }),
    );
    await store.recordZapIngest(
      indexedZapIngest({
        id: 'newer-ingest',
        receiptId: 'newer-receipt',
        createdAt: '2026-09-18T11:00:00.000Z',
        bolt11: 'lnbc-shared-new',
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(backfillZapPayments(store)).resolves.toBe(1);
    expect(await store.claimZapPayment(paymentHash, 'older-receipt', new Date())).toBe(true);
    expect(await store.claimZapPayment(paymentHash, 'newer-receipt', new Date())).toBe(false);
    expect(loggedEvents(warn)).toEqual([
      expect.objectContaining({
        event: 'nostr.zap.backfill.conflict',
        receiptId: 'newer-receipt',
      }),
      expect.objectContaining({ event: 'nostr.zap.backfill.done', claimed: 1, total: 2 }),
    ]);
    warn.mockRestore();
  });

  it('accepts the same owner again on an idempotent second pass', async () => {
    const store = new InMemoryMessageStore();
    mockedDecode.mockReturnValue({ paymentHash: '22'.repeat(32), amountMsat: 21_000 });
    await store.recordZapIngest(
      indexedZapIngest({
        id: 'repeat-ingest',
        receiptId: 'repeat-receipt',
        createdAt: '2026-09-18T10:00:00.000Z',
        bolt11: 'lnbc-repeat',
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(backfillZapPayments(store)).resolves.toBe(1);
    await expect(backfillZapPayments(store)).resolves.toBe(1);
    expect(loggedEvents(warn)).toEqual([
      expect.objectContaining({ event: 'nostr.zap.backfill.done', claimed: 1, total: 1 }),
      expect.objectContaining({ event: 'nostr.zap.backfill.done', claimed: 1, total: 1 }),
    ]);
    warn.mockRestore();
  });

  it('propagates store failures', async () => {
    class FailingBackfillStore extends InMemoryMessageStore {
      override listIndexedZapIngests(): Promise<ZapIngestRow[]> {
        return Promise.reject(new Error('backfill read failed'));
      }
    }
    await expect(backfillZapPayments(new FailingBackfillStore())).rejects.toThrow(
      'backfill read failed',
    );
  });
});

describe('backfillExternalZappers', () => {
  it('stops after an empty initial page without advancing a cursor', async () => {
    const store = new BackfillRowsStore([]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      backfillExternalZappers(store, {
        auth: new InMemoryAuthStore(),
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(0);

    expect(store.backfillCalls).toEqual([{ limit: 200, before: undefined }]);
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ event: 'nostr.zapper.backfill.done', scanned: 0 }),
    );
    warn.mockRestore();
  });

  it('pages past 450 newer unattributable receipts and is idempotent', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'paged-backfill-author',
      messageId: 'paged-backfill-parent',
    });
    for (let index = 0; index < 450; index += 1) {
      const receiptId = `newer-unattributable-${index.toString().padStart(3, '0')}`;
      await store.recordZapReceipt(receiptId, parentId, 1, null);
      await store.recordZapIngest({
        id: `newer-ingest-${index.toString().padStart(3, '0')}`,
        createdAt: new Date('2026-09-18T11:00:00.000Z'),
        receiptId,
        noteEventId: NOTE_EVENT_ID,
        messageId: parentId,
        outcome: 'indexed',
        reason: null,
        amountSats: 1,
        receiptPubkey: PROVIDER_PUBKEY,
        receipt: {
          id: `mismatched-${receiptId}`,
          pubkey: PROVIDER_PUBKEY,
          kind: 9735,
          tags: [],
        },
      });
    }
    const fixture = externalZapFixture({
      receiptId: 'older-valid-receipt',
      bolt11: 'lnbc-older-valid',
      content: 'older gift',
    });
    await store.recordZapReceipt(fixture.receipt.id, parentId, 21, null);
    await store.recordZapIngest({
      id: 'older-valid-ingest',
      createdAt: new Date('2026-09-18T10:00:00.000Z'),
      receiptId: fixture.receipt.id,
      noteEventId: NOTE_EVENT_ID,
      messageId: parentId,
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: PROVIDER_PUBKEY,
      receipt: { ...fixture.receipt },
    });
    mockedDecode.mockReturnValue({ paymentHash: '90'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '90'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const deps = {
      auth,
      querier: new RecordingQuerier(),
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_800_000_000_000,
    };

    await expect(backfillExternalZappers(store, deps)).resolves.toBe(1);
    expect(await store.listReplies(parentId)).toHaveLength(1);
    expect((await store.listReplies(parentId))[0]?.text).toBe('older gift');
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({
        event: 'nostr.zapper.backfill.done',
        scanned: 451,
        verified: 1,
        attributed: 1,
        gifts: 1,
      }),
    );

    const summaries: unknown[] = [];
    await expect(
      backfillExternalZappers(store, {
        ...deps,
        onComplete: (summary) => summaries.push(summary),
      }),
    ).resolves.toBe(0);
    expect(summaries).toEqual([{ scanned: 450, reachedCeiling: false }]);
    expect(await store.listReplies(parentId)).toHaveLength(1);
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({
        event: 'nostr.zapper.backfill.done',
        scanned: 450,
        verified: 0,
        attributed: 0,
        gifts: 0,
      }),
    );
    warn.mockRestore();
  });

  it('does not report completion when the scan throws', async () => {
    const store = new BackfillRowsStore([]);
    store.listUnattributedIndexedReceipts = async () => {
      throw new Error('receipts unavailable');
    };
    const summaries: unknown[] = [];
    await expect(
      backfillExternalZappers(store, {
        auth: new InMemoryAuthStore(),
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
        onComplete: (summary) => summaries.push(summary),
      }),
    ).rejects.toThrow('receipts unavailable');
    expect(summaries).toEqual([]);
  });

  it('stops and logs after scanning the 10,000-receipt ceiling', async () => {
    const rows = Array.from({ length: 10_001 }, (_, index) =>
      backfillRow(`ceiling-receipt-${index}`, {
        id: `mismatched-ceiling-receipt-${index}`,
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [],
      }),
    );
    const store = new BackfillRowsStore(rows);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const summaries: unknown[] = [];
    await expect(
      backfillExternalZappers(store, {
        auth: new InMemoryAuthStore(),
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
        onComplete: (summary) => summaries.push(summary),
      }),
    ).resolves.toBe(0);

    expect(summaries).toEqual([{ scanned: 10_000, reachedCeiling: true }]);
    expect(store.backfillCalls).toHaveLength(50);
    expect(store.backfillCalls[0]).toEqual({ limit: 200, before: undefined });
    expect(store.backfillCalls.at(-1)?.limit).toBe(200);
    expect(store.backfillCalls.at(-1)?.before).toBeDefined();
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ event: 'nostr.zapper.backfill.ceiling', ceiling: 10_000 }),
    );
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ event: 'nostr.zapper.backfill.done', scanned: 10_000 }),
    );
    warn.mockRestore();
  });

  it('does not skip or repeat rows when a seen receipt is attributed between pages', async () => {
    const rows = [
      backfillRow('zz-attributed-between-pages', {
        id: 'mismatched-attributed-between-pages',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [],
      }),
      ...Array.from({ length: 199 }, (_, index) =>
        backfillRow(`yy-staying-receipt-${index.toString().padStart(3, '0')}`, {
          id: `mismatched-staying-receipt-${index.toString().padStart(3, '0')}`,
          pubkey: PROVIDER_PUBKEY,
          kind: 9735,
          tags: [],
        }),
      ),
      backfillRow('aa-oldest-receipt', {
        id: 'mismatched-oldest-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [],
      }),
    ];
    const store = new BetweenPagesAttributionStore(rows);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      backfillExternalZappers(store, {
        auth: new InMemoryAuthStore(),
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(0);

    expect(store.backfillCalls).toHaveLength(2);
    expect(store.backfillCalls[0]).toEqual({ limit: 200, before: undefined });
    expect(store.backfillCalls[1]?.before).toEqual({
      createdAt: new Date('2026-09-18T10:00:00.000Z'),
      eventId: 'yy-staying-receipt-000',
    });
    expect(store.returnedReceiptIds).toHaveLength(201);
    expect(new Set(store.returnedReceiptIds).size).toBe(201);
    expect(store.returnedReceiptIds).toContain('aa-oldest-receipt');
    warn.mockRestore();
  });

  it('creates an external gift reply and skips an account-owned pubkey', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'backfill-author',
      messageId: 'backfill-parent',
    });
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    const request = finalizeEvent(
      {
        kind: 9734,
        created_at: 1_700_000_000,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['amount', '21000'],
        ],
        content: 'historical gift',
      },
      secret,
    );
    const description = JSON.stringify(request);
    const hash = createHash('sha256').update(description).digest('hex');
    mockedDecode.mockReturnValue({ paymentHash: '91'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '91'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: hash,
      expirySeconds: null,
    });
    await store.recordZapReceipt('backfill-receipt', parentId, 21, null);
    await store.recordZapIngest({
      id: 'backfill-ingest',
      createdAt: new Date('2026-09-18T10:00:00Z'),
      receiptId: 'backfill-receipt',
      noteEventId: NOTE_EVENT_ID,
      messageId: parentId,
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: PROVIDER_PUBKEY,
      receipt: {
        id: 'backfill-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-backfill'],
          ['description', description],
        ],
        created_at: 1_700_000_100,
        content: '',
        sig: 'sig',
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      backfillExternalZappers(store, {
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(1);
    expect(await store.listZapperPubkeys()).toEqual([pubkey]);
    expect((await store.listReplies(parentId))[0]).toMatchObject({
      accountId: null,
      authorPubkey: pubkey,
      text: 'historical gift',
      nostrPublishState: 'skipped',
    });

    await auth.setNostrKeyIfAbsent('backfill-author', {
      pubkey,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    const secondStore = new InMemoryMessageStore();
    await secondStore.create((await store.getById(parentId))!);
    await secondStore.recordZapReceipt('member-receipt', parentId, 21, null);
    await secondStore.recordZapIngest({
      ...(await store.listZapIngests(1))[0]!,
      id: 'member-ingest',
      receiptId: 'member-receipt',
      receipt: { ...(await store.listZapIngests(1))[0]!.receipt, id: 'member-receipt' },
    });
    await expect(
      backfillExternalZappers(secondStore, {
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(0);
    expect(await secondStore.listZapperPubkeys()).toEqual([]);
    expect(
      loggedEvents(warn).some((event) => event['event'] === 'nostr.zapper.backfill.done'),
    ).toBe(true);
    warn.mockRestore();
    mockedInspect.mockReset();
  });

  it('does not record entitlement when the credited amount is below the minimum', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'backfill-zero-author',
      messageId: 'backfill-zero-parent',
    });
    const fixture = externalZapFixture({
      receiptId: 'backfill-zero-receipt',
      bolt11: 'lnbc-backfill-zero',
    });
    mockedDecode.mockReturnValue({ paymentHash: '92'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '92'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    await store.recordZapReceipt(fixture.receipt.id, parentId, 0, null);
    await store.recordZapIngest({
      id: 'backfill-zero-ingest',
      createdAt: new Date('2026-09-18T10:00:00Z'),
      receiptId: fixture.receipt.id,
      noteEventId: NOTE_EVENT_ID,
      messageId: parentId,
      outcome: 'indexed',
      reason: null,
      amountSats: 0,
      receiptPubkey: PROVIDER_PUBKEY,
      receipt: { ...fixture.receipt },
    });
    const recordZapper = vi.spyOn(store, 'recordZapper');

    await expect(
      backfillExternalZappers(store, {
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(1);

    expect(recordZapper).not.toHaveBeenCalled();
    expect(await store.listZapperPubkeys()).toEqual([]);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it.each([
    [
      'a mismatched receipt id',
      { id: 'different-backfill-id', pubkey: PROVIDER_PUBKEY, kind: 9735, tags: [] },
    ],
    [
      'a missing tags field',
      { id: 'malformed-backfill-receipt', pubkey: PROVIDER_PUBKEY, kind: 9735 },
    ],
    [
      'a non-array tags field',
      {
        id: 'malformed-backfill-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: 'not-tags',
      },
    ],
    [
      'a tag containing a non-string part',
      {
        id: 'malformed-backfill-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [['e', 21]],
      },
    ],
  ])('skips %s in the stored backfill frame', async (_caseName, receipt) => {
    const store = new BackfillRowsStore([backfillRow('malformed-backfill-receipt', receipt)]);
    const auth = new InMemoryAuthStore();
    const recordZapper = vi.spyOn(store, 'recordZapper');
    mockedDecode.mockClear();
    mockedInspect.mockClear();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      backfillExternalZappers(store, {
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(0);

    expect(mockedDecode).not.toHaveBeenCalled();
    expect(mockedInspect).not.toHaveBeenCalled();
    expect(recordZapper).not.toHaveBeenCalled();
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ verified: 0, attributed: 0, gifts: 0 }),
    );
    warn.mockRestore();
  });

  it.each([
    ['has no e tag', [['bolt11', 'lnbc-backfill-tags']]],
    [
      'has an empty e tag',
      [
        ['e', ''],
        ['bolt11', 'lnbc-backfill-tags'],
      ],
    ],
    ['has no bolt11 tag', [['e', NOTE_EVENT_ID]]],
  ])('skips a stored backfill frame that %s', async (_caseName, tags) => {
    const receiptId = 'missing-backfill-tag-receipt';
    const store = new BackfillRowsStore([
      backfillRow(receiptId, {
        id: receiptId,
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags,
      }),
    ]);
    mockedDecode.mockClear();
    mockedInspect.mockClear();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      backfillExternalZappers(store, {
        auth: new InMemoryAuthStore(),
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(0);

    expect(mockedDecode).not.toHaveBeenCalled();
    expect(mockedInspect).not.toHaveBeenCalled();
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ verified: 0, attributed: 0, gifts: 0 }),
    );
    warn.mockRestore();
  });

  it.each(['decode failure', 'inspection failure', 'sub-sat amount'] as const)(
    'skips a stored backfill frame after %s',
    async (failure) => {
      const receiptId = `decoded-backfill-${failure.replaceAll(' ', '-')}`;
      const store = new BackfillRowsStore([
        backfillRow(receiptId, {
          id: receiptId,
          pubkey: PROVIDER_PUBKEY,
          kind: 9735,
          tags: [
            ['e', NOTE_EVENT_ID],
            ['bolt11', 'lnbc-backfill-decoder'],
          ],
        }),
      ]);
      mockedDecode.mockReturnValue(
        failure === 'decode failure'
          ? null
          : {
              paymentHash: '93'.repeat(32),
              amountMsat: failure === 'sub-sat amount' ? 999 : 21_000,
            },
      );
      mockedInspect.mockReturnValue(
        failure === 'inspection failure'
          ? null
          : {
              paymentHash: '93'.repeat(32),
              amountMsat: 21_000,
              description: null,
              descriptionHash: '94'.repeat(32),
              expirySeconds: null,
            },
      );
      const recordZapper = vi.spyOn(store, 'recordZapper');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(
        backfillExternalZappers(store, {
          auth: new InMemoryAuthStore(),
          querier: new RecordingQuerier(),
          urls: URLS,
          timeoutMs: 50,
          now: () => 1_800_000_000_000,
        }),
      ).resolves.toBe(0);

      expect(recordZapper).not.toHaveBeenCalled();
      expect(loggedEvents(warn)).toContainEqual(
        expect.objectContaining({ verified: 0, attributed: 0, gifts: 0 }),
      );
      warn.mockRestore();
    },
  );

  it('accepts a stored frame that omits optional receipt fields', async () => {
    const auth = new InMemoryAuthStore();
    const fixture = externalZapFixture({
      receiptId: 'optional-backfill-receipt',
      bolt11: 'lnbc-optional-backfill',
    });
    const storedReceipt = {
      id: fixture.receipt.id,
      pubkey: fixture.receipt.pubkey,
      kind: fixture.receipt.kind,
      tags: fixture.receipt.tags,
    };
    const row = backfillRow(fixture.receipt.id, storedReceipt, 'optional-backfill-parent');
    const store = new BackfillRowsStore([row]);
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'optional-backfill-author',
      messageId: row.messageId,
    });
    await store.recordZapReceipt(fixture.receipt.id, parentId, 21, null);
    mockedDecode.mockReturnValue({ paymentHash: '95'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '95'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });

    await expect(
      backfillExternalZappers(store, {
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(1);

    expect(store.backfillRows[0]?.receipt).not.toHaveProperty('created_at');
    expect(store.backfillRows[0]?.receipt).not.toHaveProperty('sig');
    expect(store.backfillRows[0]?.receipt).not.toHaveProperty('content');
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.createdAt).toEqual(row.createdAt);
  });

  it('keeps an account-owned zap request out of the external backfill', async () => {
    const auth = new InMemoryAuthStore();
    const fixture = externalZapFixture({
      receiptId: 'member-only-backfill-receipt',
      bolt11: 'lnbc-member-only-backfill',
    });
    const row = backfillRow(
      fixture.receipt.id,
      { ...fixture.receipt },
      'member-only-backfill-parent',
    );
    const store = new BackfillRowsStore([row]);
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'member-only-backfill-owner',
      messageId: row.messageId,
    });
    await auth.setNostrKeyIfAbsent('member-only-backfill-owner', {
      pubkey: fixture.pubkey,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    await store.recordZapReceipt(fixture.receipt.id, parentId, 21, null);
    mockedDecode.mockReturnValue({ paymentHash: '96'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '96'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const recordZapper = vi.spyOn(store, 'recordZapper');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      backfillExternalZappers(store, {
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(0);

    expect(recordZapper).not.toHaveBeenCalled();
    expect(await store.listZapperPubkeys()).toEqual([]);
    expect(await store.listReplies(parentId)).toEqual([]);
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ verified: 0, attributed: 0, gifts: 0 }),
    );
    warn.mockRestore();
  });

  it('keeps a zap request signed by a retired member key (KEK rotation) out of the external backfill', async () => {
    const fixture = externalZapFixture({
      receiptId: 'retired-key-backfill-receipt',
      bolt11: 'lnbc-retired-key-backfill',
    });
    // The signer is no current account key, but a member's key retired by a
    // KEK rotation: 21.gifts' own key, never an outside zapper.
    class RetiredSignerAuthStore extends InMemoryAuthStore {
      readonly retiredLookups: string[] = [];

      override async isRetiredNostrPubkey(pubkey: string): Promise<boolean> {
        this.retiredLookups.push(pubkey);
        return pubkey === fixture.pubkey;
      }
    }
    const auth = new RetiredSignerAuthStore();
    const row = backfillRow(
      fixture.receipt.id,
      { ...fixture.receipt },
      'retired-key-backfill-parent',
    );
    const store = new BackfillRowsStore([row]);
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'retired-key-backfill-owner',
      messageId: row.messageId,
    });
    await store.recordZapReceipt(fixture.receipt.id, parentId, 21, null);
    mockedDecode.mockReturnValue({ paymentHash: '97'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '97'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const recordZapper = vi.spyOn(store, 'recordZapper');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      backfillExternalZappers(store, {
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_800_000_000_000,
      }),
    ).resolves.toBe(0);

    // The guard itself ran for this signer.
    expect(auth.retiredLookups).toEqual([fixture.pubkey]);
    expect(recordZapper).not.toHaveBeenCalled();
    expect(await store.listZapperPubkeys()).toEqual([]);
    expect(await store.listReplies(parentId)).toEqual([]);
    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ verified: 0, attributed: 0, gifts: 0 }),
    );
    warn.mockRestore();
  });
});

describe('manual invoice settlement', () => {
  it('derives a lowercase deterministic 64-hex receipt id', () => {
    const paymentHash = 'AB'.repeat(32);
    const expected = createHash('sha256')
      .update(`21gifts-manual-settle:${paymentHash.toLowerCase()}`)
      .digest('hex');
    expect(manualReceiptIdForPaymentHash(paymentHash)).toBe(expected);
    expect(manualReceiptIdForPaymentHash(paymentHash)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects malformed hashes, notes, and optional preimages before lookup', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const settle = (paymentHash: string, note: string, preimage?: string) =>
      settleInvoiceManually({
        store,
        auth,
        now: () => 1,
        paymentHash,
        note,
        ...(preimage === undefined ? {} : { preimage }),
      });
    await expect(settle('bad', 'evidence')).resolves.toEqual({ ok: false, reason: 'shape' });
    await expect(settle('aa'.repeat(32), '   ')).resolves.toEqual({
      ok: false,
      reason: 'note',
    });
    await expect(settle('aa'.repeat(32), 'a'.repeat(MESSAGE_MAX_LENGTH + 1))).resolves.toEqual({
      ok: false,
      reason: 'note',
    });
    await expect(settle('aa'.repeat(32), 'bad\u0001note')).resolves.toEqual({
      ok: false,
      reason: 'note',
    });
    await expect(settle('aa'.repeat(32), 'evidence', 'bad')).resolves.toEqual({
      ok: false,
      reason: 'shape',
    });
    await expect(settle('aa'.repeat(32), 'evidence', 'bb'.repeat(32))).resolves.toEqual({
      ok: false,
      reason: 'preimage',
    });
    expect(await store.listZapIngests(10)).toEqual([]);
  });

  it('rejects missing or unusable successful invoices', async () => {
    const auth = new InMemoryAuthStore();
    const hash = '31'.repeat(32);
    await expect(
      settleInvoiceManually({
        store: new InMemoryMessageStore(),
        auth,
        now: () => 1,
        paymentHash: hash,
        note: 'evidence',
      }),
    ).resolves.toEqual({ ok: false, reason: 'invoice' });

    for (const overrides of [
      { amountSats: 1.5 },
      { amountSats: 0 },
      { pr: null },
      { pr: '   ' },
    ] satisfies Array<Partial<MessageInvoiceAttempt>>) {
      const store = new InMemoryMessageStore();
      await seedManualInvoice(store, hash, overrides);
      await expect(
        settleInvoiceManually({
          store,
          auth,
          now: () => 1,
          paymentHash: hash,
          note: 'evidence',
        }),
      ).resolves.toEqual({ ok: false, reason: 'invoice' });
    }
  });

  it('rejects when the matched invoice disappears before the locked re-read', async () => {
    class DisappearingInvoiceStore extends InMemoryMessageStore {
      lookups = 0;

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        this.lookups += 1;
        return this.lookups === 1
          ? super.findOkInvoiceByPaymentHash(...args)
          : Promise.resolve(undefined);
      }
    }
    const store = new DisappearingInvoiceStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const paymentHash = '30'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      fiatPinned: true,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
    });

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1,
        paymentHash,
        note: 'invoice vanished',
      }),
    ).resolves.toEqual({ ok: false, reason: 'invoice' });
    expect(
      await store.getZapReceiptGift(manualReceiptIdForPaymentHash(paymentHash)),
    ).toBeUndefined();
  });

  it('rejects conversation, missing, and deleted message targets', async () => {
    const auth = new InMemoryAuthStore();
    const conversationStore = new InMemoryMessageStore();
    await seedManualInvoice(conversationStore, '32'.repeat(32), {
      conversationId: 'conversation',
    });
    await expect(
      settleInvoiceManually({
        store: conversationStore,
        auth,
        now: () => 1,
        paymentHash: '32'.repeat(32),
        note: 'evidence',
      }),
    ).resolves.toEqual({ ok: false, reason: 'conversation' });

    const missingStore = new InMemoryMessageStore();
    await seedManualInvoice(missingStore, '33'.repeat(32));
    await expect(
      settleInvoiceManually({
        store: missingStore,
        auth,
        now: () => 1,
        paymentHash: '33'.repeat(32),
        note: 'evidence',
      }),
    ).resolves.toEqual({ ok: false, reason: 'message' });

    const deletedStore = new InMemoryMessageStore();
    await deletedStore.create({
      id: 'manual-message',
      accountId: 'manual-author',
      name: 'Ada',
      text: 'paid',
      createdAt: new Date(1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await deletedStore.markDeleted('manual-message', new Date(2), 'moderator');
    await seedManualInvoice(deletedStore, '34'.repeat(32));
    await expect(
      settleInvoiceManually({
        store: deletedStore,
        auth,
        now: () => 1,
        paymentHash: '34'.repeat(32),
        note: 'evidence',
      }),
    ).resolves.toEqual({ ok: false, reason: 'message' });
  });

  it('keeps an all-null pinned snapshot and does not ask for a new spot', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const paymentHash = 'a1'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      fiatPinned: true,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
    });
    const fetchImpl = vi.fn(async () => new Response('no', { status: 500 }));
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1,
      paymentHash,
      note: 'pinned empty',
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    const note = await store.getById('manual-message');
    expect(note?.sats).toBe(210_000);
    expect(note?.amountUsd).toBeNull();
    expect(note?.amountChf).toBeNull();
    expect(note?.amountEur).toBeNull();
    expect(note?.amountPhp).toBeNull();
  });

  it('uses the survivor invoice after a merge completes before manual settlement locks', async () => {
    class MergedInvoiceStore extends InMemoryMessageStore {
      lookups = 0;

      override async findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPaymentHash(...args);
        this.lookups += 1;
        if (found === undefined) {
          return undefined;
        }
        return {
          ...found,
          payerAccountId: this.lookups === 1 ? 'manual-payer' : 'manual-survivor',
          fiatPinned: true,
          amountUsd: this.lookups === 1 ? '1.00' : '2.00',
        };
      }
    }
    const store = new MergedInvoiceStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await auth.createAccount({
      id: 'manual-survivor',
      linkingKey: null,
      role: 'basis',
      name: 'manual-survivor',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-survivor'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const paymentHash = 'a3'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      fiatPinned: true,
      amountUsd: '1.00',
    });
    const fetchImpl = vi.fn(async () => new Response('no', { status: 500 }));

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1,
        paymentHash,
        note: 'merge completed',
        fetchImpl,
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(store.lookups).toBe(2);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await store.getZapReceiptGift(manualReceiptIdForPaymentHash(paymentHash))).toMatchObject(
      {
        payerAccountId: 'manual-survivor',
      },
    );
    expect((await store.getById('manual-message'))?.amountUsd).toBe('2.00');
    expect(await store.listReplies('manual-message')).toEqual([
      expect.objectContaining({ accountId: 'manual-survivor', text: 'manual gift' }),
    ]);
  });

  it('resumes a credited manual receipt by restoring attribution and its ingest row', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const paymentHash = 'a2'.repeat(32);
    const receiptId = manualReceiptIdForPaymentHash(paymentHash);
    await seedManualInvoice(store, paymentHash, {
      zapRequest: { content: 'resume comment' },
    });
    await store.recordZapReceipt(receiptId, messageId, 210_000, null);

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 2_100,
        paymentHash,
        note: 'restore missing ingest',
      }),
    ).resolves.toEqual({
      ok: true,
      receiptId,
      messageId,
      amountSats: 210_000,
      resumed: true,
    });

    expect((await store.getById(messageId))?.sats).toBe(210_000);
    expect(await store.getZapReceiptGift(receiptId)).toMatchObject({
      payerAccountId: 'manual-payer',
      comment: 'resume comment',
    });
    expect(await store.listIndexedZapIngests()).toEqual([
      expect.objectContaining({ receiptId, outcome: 'indexed', reason: null }),
    ]);
  });

  it('records a legacy repayment invoice as paid without raising the ask', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const giver = '11111111-1111-4111-8111-111111111111';
    const paymentHash = 'b1'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      amountSats: 21,
      description: repaymentDescription(0, giver),
    });

    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_700,
      paymentHash,
      note: 'legacy repayment settled by hand',
    });

    expect(result).toEqual({
      ok: true,
      receiptId: manualReceiptIdForPaymentHash(paymentHash),
      messageId,
      amountSats: 21,
      resumed: false,
    });
    expect((await store.getById(messageId))?.sats).toBe(0);
    expect(await store.listRepayments(messageId)).toEqual([
      {
        dayIndex: 0,
        recipientAccountId: giver,
        dueSats: 21,
        paidAt: new Date(1_700),
      },
    ]);
    expect(await store.listRepaymentParts(messageId)).toEqual([]);
  });

  it('rejects a repayment when its deterministic manual receipt was already indexed', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const giver = '11111111-1111-4111-8111-111111111111';
    const paymentHash = 'b3'.repeat(32);
    const receiptId = manualReceiptIdForPaymentHash(paymentHash);
    await seedManualInvoice(store, paymentHash, {
      amountSats: 21,
      description: repaymentDescription(0, giver),
    });
    await store.recordZapIngest({
      id: 'existing-manual-repayment-ingest',
      createdAt: new Date(1),
      receiptId,
      noteEventId: null,
      messageId,
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: PROVIDER_PUBKEY,
      receipt: { tags: [] },
    });

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1_750,
        paymentHash,
        note: 'repayment receipt recovery race',
      }),
    ).resolves.toEqual({ ok: false, reason: 'duplicate' });
    expect(await store.listZapIngests(10)).toHaveLength(1);
  });

  it('rejects a repayment when its payment hash is claimed without crediting it', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const giver = '11111111-1111-4111-8111-111111111111';
    const paymentHash = 'b4'.repeat(32);
    const receiptId = manualReceiptIdForPaymentHash(paymentHash);
    await seedManualInvoice(store, paymentHash, {
      amountSats: 21,
      description: repaymentDescription(0, giver),
    });
    await store.claimZapPayment(paymentHash, 'foreign-receipt', new Date(1));
    const settleRepayment = vi.spyOn(store, 'settleRepaymentPaymentLocked');

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1_775,
        paymentHash,
        note: 'repayment payment-hash conflict',
      }),
    ).resolves.toEqual({ ok: false, reason: 'duplicate' });
    expect(settleRepayment).toHaveBeenCalledWith(
      paymentHash,
      receiptId,
      new Date(1_775),
      {
        kind: 'legacy',
        messageId,
        dayIndex: 0,
        recipientAccountId: giver,
        dueSats: 21,
        paidAt: new Date(1_775),
      },
      false,
    );
    expect(await settleRepayment.mock.results[0]!.value).toBe(false);
    expect((await store.getById(messageId))?.sats).toBe(0);
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect(await store.listRepaymentParts(messageId)).toEqual([]);
    expect(await store.getZapReceiptGift(receiptId)).toBeUndefined();
    expect(await store.listZapIngests(10)).toEqual([]);
    expect(await store.zapPaymentReceiptId(paymentHash)).toBe('foreign-receipt');
  });

  it('manual repayment settlement uses the survivor from the invoice read under lock', async () => {
    const mergedSource = '11111111-1111-4111-8111-111111111111';
    const mergeSurvivor = '22222222-2222-4222-8222-222222222222';
    class MergedRepaymentStore extends InMemoryMessageStore {
      lookups = 0;

      override async findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPaymentHash(...args);
        this.lookups += 1;
        return found === undefined
          ? undefined
          : {
              ...found,
              authorAccountId: this.lookups === 1 ? mergedSource : mergeSurvivor,
            };
      }
    }
    const store = new MergedRepaymentStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const paymentHash = 'b5'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      amountSats: 21,
      description: repaymentDescription(0, mergedSource),
    });

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1_790,
        paymentHash,
        note: 'merge completed before settlement lock',
      }),
    ).resolves.toMatchObject({ ok: true, messageId, amountSats: 21 });
    expect(store.lookups).toBe(2);
    expect(await store.listRepayments(messageId)).toEqual([
      {
        dayIndex: 0,
        recipientAccountId: mergeSurvivor,
        dueSats: 21,
        paidAt: new Date(1_790),
      },
    ]);
  });

  it('rejects a manual repayment that is no longer a repayment under the message lock', async () => {
    class ChangedRepaymentInvoiceStore extends InMemoryMessageStore {
      lookups = 0;

      override async findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPaymentHash(...args);
        this.lookups += 1;
        if (found === undefined || this.lookups === 1) {
          return found;
        }
        return { ...found, description: null };
      }
    }
    const store = new ChangedRepaymentInvoiceStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const paymentHash = 'b6'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      amountSats: 21,
      description: repaymentDescription(0, '33333333-3333-4333-8333-333333333333'),
    });

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1_800,
        paymentHash,
        note: 'locked invoice changed',
      }),
    ).resolves.toEqual({ ok: false, reason: 'invoice' });
    expect(store.lookups).toBe(2);
    expect(await store.zapPaymentReceiptId(paymentHash)).toBeUndefined();
    expect(await store.listRepayments('manual-message')).toEqual([]);
  });

  it('records a repayment-part invoice as a paid part and does not raise the ask', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const giver = '11111111-1111-4111-8111-111111111111';
    const paymentHash = 'b2'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      amountSats: 21,
      description: repaymentPartDescription(0, giver, 2, 21n, 30n),
    });
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'repayment settled by hand',
    });
    expect(result).toEqual({
      ok: true,
      receiptId: manualReceiptIdForPaymentHash(paymentHash),
      messageId,
      amountSats: 21,
      resumed: false,
    });
    expect((await store.getById(messageId))?.sats).toBe(0);
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect(await store.listRepaymentParts(messageId)).toEqual([
      {
        kind: 'part',
        messageId,
        dayIndex: 0,
        recipientAccountId: giver,
        partIndex: 2,
        units: 21n,
        sats: 21,
        shareUnits: 30n,
        paidAt: new Date(1_800),
      },
    ]);
    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1_900,
        paymentHash,
        note: 'repayment settled by hand',
      }),
    ).resolves.toEqual({ ok: false, reason: 'duplicate' });
    expect(await store.listRepaymentParts(messageId)).toHaveLength(1);
  });

  it('settles with verified preimage, receipt evidence, notification, and gift reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const preimage = '00'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, { conversationId: null });
    const notifications = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash: paymentHash.toUpperCase(),
      note: ' Wallet history checked ',
      preimage: preimage.toUpperCase(),
      notificationStore: notifications,
      pushStore,
      fiatRates: new InMemoryFiatStore(),
    });
    warn.mockRestore();
    expect(result).toEqual({
      ok: true,
      receiptId: manualReceiptIdForPaymentHash(paymentHash),
      messageId,
      amountSats: 210_000,
      resumed: false,
    });
    expect((await store.getById(messageId))?.sats).toBe(210_000);
    const ingestRow = (await store.listZapIngests(10))[0];
    expect(ingestRow?.outcome).toBe('indexed');
    expect(ingestRow?.receiptPubkey).toBeNull();
    expect(ingestRow?.receipt).toMatchObject({
      id: manualReceiptIdForPaymentHash(paymentHash),
      pubkey: '',
      kind: 9735,
      created_at: 1,
      content: '',
      sig: '',
    });
    expect(ingestRow?.receipt['tags']).toEqual([
      ['e', NOTE_EVENT_ID],
      ['bolt11', 'lnbc-manual'],
      ['description', JSON.stringify({ content: 'manual gift' })],
      ['preimage', preimage],
      ['manual', 'debug-settle'],
      ['note', 'Wallet history checked'],
    ]);
    expect((await store.listReplies(messageId))[0]?.text).toBe('manual gift');
    expect(await notifications.listByRecipient('manual-author', 10)).toHaveLength(1);
    expect(warn.mock.calls.flat().join(' ')).not.toContain(preimage);
  });

  it('skips notifyZap when the note author lookup throws', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const realGet = auth.getAccount.bind(auth);
    vi.spyOn(auth, 'getAccount').mockImplementation(async (id: string) => {
      if (id === 'manual-author') {
        throw new Error('author boom');
      }
      return realGet(id);
    });
    const preimage = '0e'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, { conversationId: null });
    const notifications = new InMemoryNotificationStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 1_800,
        paymentHash,
        note: 'author lookup failed',
        preimage,
        notificationStore: notifications,
      }),
    ).rejects.toThrow('author boom');
    warn.mockRestore();
    expect(
      await store.getZapReceiptGift(manualReceiptIdForPaymentHash(paymentHash)),
    ).toBeUndefined();
    expect(await store.listIndexedZapIngests()).toEqual([]);
    expect((await store.getById(messageId))?.sats).toBe(0);
    expect(await notifications.listByRecipient('manual-author', 10)).toHaveLength(0);
  });

  it('turns a platform-note zap comment into a top-level post', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '12'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: 'Hello from Ada' },
    });
    const notifications = new InMemoryNotificationStore();
    const spendPing = { ping: vi.fn(async () => undefined) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose fee',
      preimage,
      notificationStore: notifications,
      spendPing,
      postLimiter: new PostRateLimiter(),
      conversations: new InMemoryConversationStore(),
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    const created = (await store.listLatest(20)).find((row) => row.text === 'Hello from Ada');
    expect(created?.parentId).toBeNull();
    expect(created?.accountId).toBe('manual-payer');
    expect(created?.sats).toBe(0);
    expect(spendPing.ping).toHaveBeenCalledTimes(0);
    const kinds = (await notifications.listByRecipient('manual-author', 10)).map((row) => row.type);
    expect(kinds).toEqual(['forum_post']);
  });

  it('pings spend with the payer wallet address after a compose post when eligible today', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'eligible-author',
      messageId: 'eligible-message',
    });
    const platform = await auth.getAccount('eligible-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'eligible-payer',
      linkingKey: null,
      role: 'verified',
      name: 'Ada',
      username: 'ada-eligible',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('eligible-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'eligible-payer', 'ada-eligible');
    const mediaPostId = '77777777-7777-4777-8777-777777777777';
    await store.create(
      {
        id: mediaPostId,
        accountId: 'eligible-payer',
        name: 'Ada',
        text: 'Today',
        createdAt: new Date(1_700),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) },
    );
    const fundingStore = new InMemoryFundingStore([
      {
        accountId: 'eligible-payer',
        status: 'admitted',
        appliedAt: 1,
        decidedAt: 2,
        decidedBy: 'staff',
        trialUtcDate: null,
        admittedAt: 2,
        note: null,
      },
    ]);
    const preimage = '13'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      messageId: 'eligible-message',
      payerAccountId: 'eligible-payer',
      authorAccountId: 'eligible-author',
      zapRequest: { content: 'Eligible compose' },
    });
    const spendPing = { ping: vi.fn(async () => undefined) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'eligible compose',
      preimage,
      spendPing,
      fundingStore,
      postLimiter: new PostRateLimiter(),
      lnurlServer: LNURL_SERVER,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    const created = (await store.listLatest(20)).find((row) => row.text === 'Eligible compose');
    expect(created?.accountId).toBe('eligible-payer');
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada-eligible@example.test',
      mediaPostId,
      'daily',
      'admitted',
    );
  });

  describe('compose spend ping from the grant gate day', () => {
    const GATE_NOW = Date.parse('2026-10-29T12:00:00.000Z');

    /** Settle an admitted payer's platform-note compose on a gated day. */
    async function settleGated(
      share: boolean,
      requiredFrom: string | null = '2026-10-29',
      hasTodayMedia = true,
    ): Promise<{
      ping: ReturnType<typeof vi.fn>;
      createdId: string | undefined;
      events: Array<Record<string, unknown>>;
    }> {
      const store = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      const messageId = await seedStore({
        store,
        auth,
        accountId: 'gated-author',
        messageId: 'gated-message',
      });
      const platform = await auth.getAccount('gated-author');
      await auth.updateAccount({ ...platform!, isPlatform: true, profileMessageId: messageId });
      await auth.createAccount({
        id: 'gated-payer',
        linkingKey: null,
        role: 'verified',
        name: 'Ada',
        username: 'ada-gated',
        walletRequired: true,
        forumLawsDismissed: false,
        location: null,
        viewKey: viewKeyFor('gated-payer'),
        createdAt: 2,
        rulesAgreedAt: 1,
      });
      await verifyWallet(auth, 'gated-payer', 'ada-gated');
      const mediaPostId = '88888888-8888-4888-8888-888888888888';
      if (hasTodayMedia) {
        await store.create(
          {
            id: mediaPostId,
            accountId: 'gated-payer',
            name: 'Ada',
            text: 'Today',
            createdAt: new Date(GATE_NOW - 1),
            hasPhoto: true,
            ...unsignedNostrDefaults(),
          },
          { contentType: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) },
        );
      }
      if (share) {
        const payer = await auth.getAccount('gated-payer');
        await storeRecoveryShare(auth, 'gated-payer', payer!.sparkPubkey!);
      }
      const fundingStore = new InMemoryFundingStore([
        {
          accountId: 'gated-payer',
          status: 'admitted',
          appliedAt: 1,
          decidedAt: 2,
          decidedBy: 'staff',
          trialUtcDate: null,
          admittedAt: 2,
          note: null,
        },
      ]);
      const preimage = '15'.repeat(32);
      const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
      await seedManualInvoice(store, paymentHash, {
        conversationId: null,
        messageId: 'gated-message',
        payerAccountId: 'gated-payer',
        authorAccountId: 'gated-author',
        zapRequest: { content: 'Gated compose' },
      });
      const ping = vi.fn(async () => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const result = await settleInvoiceManually({
        store,
        auth,
        now: () => GATE_NOW,
        paymentHash,
        note: 'gated compose',
        preimage,
        spendPing: { ping },
        fundingStore,
        recoveryShareRequiredFrom: requiredFrom,
        postLimiter: new PostRateLimiter(),
        lnurlServer: LNURL_SERVER,
      });
      const events = warn.mock.calls
        .map((call) => call[0])
        .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
        .map((arg) => JSON.parse(arg) as Record<string, unknown>);
      warn.mockRestore();
      expect(result.ok).toBe(true);
      const created = (await store.listLatest(20)).find((row) => row.text === 'Gated compose');
      expect(created?.accountId).toBe('gated-payer');
      return { ping, createdId: created?.id, events };
    }

    it('pings an admitted payer with a recovery share', async () => {
      const { ping } = await settleGated(true);
      expect(ping).toHaveBeenCalledWith(
        'ada-gated@example.test',
        '88888888-8888-4888-8888-888888888888',
        'daily',
        'admitted',
      );
    });

    it.each([
      ['the day before the start day', '2026-10-30'],
      ['an unset start day', null],
    ])('pings an admitted payer without a share on %s', async (_label, requiredFrom) => {
      const { ping } = await settleGated(false, requiredFrom);
      expect(ping).toHaveBeenCalledWith(
        'ada-gated@example.test',
        '88888888-8888-4888-8888-888888888888',
        'daily',
        'admitted',
      );
    });

    it('skips an admitted payer without a recovery share as not eligible', async () => {
      const { ping, events } = await settleGated(false);
      expect(ping).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({ event: 'spend.ping.skipped', reason: 'not_eligible' }),
      );
    });

    it('skips an eligible compose payer without a media post today', async () => {
      const { ping, events } = await settleGated(true, '2026-10-29', false);
      expect(ping).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({ event: 'spend.ping.skipped', reason: 'media_post' }),
      );
    });
  });

  it('skips the compose spend ping when the payer has no receiving address', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'eligible-author',
      messageId: 'eligible-message',
    });
    const platform = await auth.getAccount('eligible-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'eligible-payer',
      linkingKey: null,
      role: 'verified',
      name: 'Ada',
      username: 'ada-eligible',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('eligible-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'eligible-payer', 'ada-eligible');
    const fundingStore = new InMemoryFundingStore([
      {
        accountId: 'eligible-payer',
        status: 'admitted',
        appliedAt: 1,
        decidedAt: 2,
        decidedBy: 'staff',
        trialUtcDate: null,
        admittedAt: 2,
        note: null,
      },
    ]);
    const preimage = '13'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      messageId: 'eligible-message',
      payerAccountId: 'eligible-payer',
      authorAccountId: 'eligible-author',
      zapRequest: { content: 'Eligible compose' },
    });
    const spendPing = { ping: vi.fn(async () => undefined) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'eligible compose',
      preimage,
      spendPing,
      fundingStore,
      postLimiter: new PostRateLimiter(),
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    const created = (await store.listLatest(20)).find((row) => row.text === 'Eligible compose');
    expect(created?.accountId).toBe('eligible-payer');
    // Without the LNURL server the payer has no receiving address to pay out to.
    expect(spendPing.ping).toHaveBeenCalledTimes(0);
  });

  it('logs spend.ping.failed when compose funding lookup throws', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'throw-author',
      messageId: 'throw-message',
    });
    const platform = await auth.getAccount('throw-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'throw-payer',
      linkingKey: null,
      role: 'verified',
      name: 'Ada',
      username: 'ada-throw',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('throw-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'throw-payer', 'ada-throw');
    const preimage = '14'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      messageId: 'throw-message',
      payerAccountId: 'throw-payer',
      authorAccountId: 'throw-author',
      zapRequest: { content: 'Throw compose' },
    });
    const spendPing = { ping: vi.fn(async () => undefined) };
    const fundingStore = new InMemoryFundingStore();
    vi.spyOn(fundingStore, 'getByAccountId').mockRejectedValue(new Error('funding boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'throw compose',
      preimage,
      spendPing,
      fundingStore,
      postLimiter: new PostRateLimiter(),
      lnurlServer: LNURL_SERVER,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect(spendPing.ping).toHaveBeenCalledTimes(0);
  });

  it('skips a platform-note compose when the payer is missing forum.post fields', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const preimage = '19'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: 'Needs a username' },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose missing username',
      preimage,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect((await store.listLatest(20)).filter((row) => row.accountId === 'manual-payer')).toEqual(
      [],
    );
  });

  it('skips a platform-note compose when the post limiter denies', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '1a'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: 'Rate limited' },
    });
    const limiter = new PostRateLimiter();
    vi.spyOn(limiter, 'allow').mockReturnValue(false);
    const patches = vi.spyOn(store, 'updateZapReceiptGift');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose limited',
      preimage,
      postLimiter: limiter,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect((await store.listLatest(20)).filter((row) => row.accountId === 'manual-payer')).toEqual(
      [],
    );
    // A refused reply never sets the payer first and clears it again: that pair
    // of writes repeated on every later ingest pass.
    expect(patches.mock.calls.map(([, patch]) => patch.payerAccountId)).toEqual([null]);
    const receiptId = patches.mock.calls[0]?.[0] ?? '';
    expect(await store.getZapReceiptGift(receiptId)).toMatchObject({
      payerAccountId: null,
      comment: 'Rate limited',
    });
  });

  it('still creates a platform-note post when notify or spendPing throw', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '1b'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: 'Notify boom' },
    });
    const notifications = new InMemoryNotificationStore();
    vi.spyOn(notifications, 'create').mockRejectedValue(new Error('notify boom'));
    const spendPing = {
      ping: vi.fn(async () => {
        throw new Error('ping boom');
      }),
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose notify boom',
      preimage,
      notificationStore: notifications,
      spendPing,
      pushStore: new InMemoryPushStore(),
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect(
      (await store.listLatest(20)).some((row) => row.text === 'Notify boom' && row.sats === 0),
    ).toBe(true);
  });

  it('still creates a platform-note reply when notifyForumReply throws', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const parentId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    await store.create({
      id: parentId,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: feeId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '1c'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: `inReplyTo:${parentId}\nThanks boom` },
    });
    const notifications = new InMemoryNotificationStore();
    vi.spyOn(notifications, 'create').mockRejectedValue(new Error('reply notify boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose reply notify boom',
      preimage,
      notificationStore: notifications,
      pushStore: new InMemoryPushStore(),
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect((await store.listReplies(parentId))[0]?.text).toBe('Thanks boom');
  });

  it('turns a platform-note inReplyTo comment into a reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const parentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await store.create({
      id: parentId,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: feeId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '13'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: `inReplyTo:${parentId}\nThanks` },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose reply fee',
      preimage,
      conversations: new InMemoryConversationStore(),
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    const reply = (await store.listReplies(parentId))[0];
    expect(reply?.text).toBe('Thanks');
    expect(reply?.sats).toBe(0);
  });

  it('skips an empty platform-note zap comment', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '14'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: '' },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'empty compose fee',
      preimage,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect((await store.listLatest(20)).filter((row) => row.accountId === 'manual-payer')).toEqual(
      [],
    );
  });

  it('skips a platform-note inReplyTo prefix with an empty body', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const parentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await store.create({
      id: parentId,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: messageId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '18'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: `inReplyTo:${parentId}` },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'empty compose reply',
      preimage,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect(await store.listReplies(parentId)).toEqual([]);
    expect((await store.listLatest(20)).filter((row) => row.accountId === 'manual-payer')).toEqual(
      [],
    );
  });

  it('falls back to a top-level post when inReplyTo is not a live parent', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: feeId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const missingParent = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const preimage = '15'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: `inReplyTo:${missingParent}\nStill a post` },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose missing parent',
      preimage,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    const created = (await store.listLatest(20)).find((row) => row.text === 'Still a post');
    expect(created?.parentId).toBeNull();
    expect(created?.accountId).toBe('manual-payer');
    expect(created?.sats).toBe(0);
  });

  it('falls back to a top-level post when inReplyTo is a nested reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const nestedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await store.create({
      id: rootId,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'root',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: nestedId,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'nested',
      createdAt: new Date('2026-08-28T00:01:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: rootId,
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: feeId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '16'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: `inReplyTo:${nestedId}\nUnnested` },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose nested parent',
      preimage,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    const created = (await store.listLatest(20)).find((row) => row.text === 'Unnested');
    expect(created?.parentId).toBeNull();
    expect(created?.sats).toBe(0);
  });

  it('falls back to a top-level post when inReplyTo is hidden', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const hiddenId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await store.create({
      id: hiddenId,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'hidden',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      deletedAt: new Date('2026-08-29T00:00:00.000Z'),
    });
    const platform = await auth.getAccount('manual-author');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: feeId,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const preimage = '17'.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(store, paymentHash, {
      conversationId: null,
      zapRequest: { content: `inReplyTo:${hiddenId}\nAfter hide` },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose hidden parent',
      preimage,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
    const created = (await store.listLatest(20)).find((row) => row.text === 'After hide');
    expect(created?.parentId).toBeNull();
    expect(created?.sats).toBe(0);
  });

  it('settles without preimage when the payer is missing', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
      eventId: '',
    });
    const hash = '35'.repeat(32);
    await seedManualInvoice(store, hash, { zapRequest: null });
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 2_000,
      paymentHash: hash,
      note: 'wallet screenshot',
    });
    expect(result.ok).toBe(true);
    const tags = (await store.listZapIngests(10))[0]?.receipt['tags'];
    expect(tags).toEqual([
      ['bolt11', 'lnbc-manual'],
      ['manual', 'debug-settle'],
      ['note', 'wallet screenshot'],
    ]);
    expect(await store.listReplies('manual-message')).toEqual([]);
  });

  it('skips notification for a Damus-only parent but still inserts the payer reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await store.create({
      id: 'manual-message',
      accountId: null,
      name: 'Damus',
      text: 'paid',
      createdAt: new Date(1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: null,
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const hash = '36'.repeat(32);
    await seedManualInvoice(store, hash);
    const notifications = new InMemoryNotificationStore();
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 2_000,
      paymentHash: hash,
      note: 'wallet screenshot',
      notificationStore: notifications,
    });
    expect(result.ok).toBe(true);
    expect(await notifications.listByRecipient('manual-payer', 10)).toEqual([]);
    expect(await store.listReplies('manual-message')).toHaveLength(1);
  });

  it('rejects manual receipt, indexed payment hash, and record races as duplicates', async () => {
    const auth = new InMemoryAuthStore();
    const hash = '37'.repeat(32);
    const receiptStore = new InMemoryMessageStore();
    await receiptStore.create({
      id: 'manual-message',
      accountId: 'manual-author',
      name: 'Ada',
      text: 'paid',
      createdAt: new Date(1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await seedManualInvoice(receiptStore, hash);
    const args = {
      store: receiptStore,
      auth,
      now: () => 1,
      paymentHash: hash,
      note: 'evidence',
    };
    expect((await settleInvoiceManually(args)).ok).toBe(true);
    await expect(settleInvoiceManually(args)).resolves.toEqual({ ok: false, reason: 'duplicate' });

    const indexedStore = new InMemoryMessageStore();
    await indexedStore.create({
      id: 'manual-message',
      accountId: 'manual-author',
      name: 'Ada',
      text: 'paid',
      createdAt: new Date(1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await seedManualInvoice(indexedStore, hash);
    mockedDecode.mockReturnValue({ paymentHash: hash, amountMsat: 210_000_000 });
    await indexedStore.recordZapIngest({
      id: 'existing-ingest',
      createdAt: new Date(1),
      receiptId: 'existing-receipt',
      noteEventId: null,
      messageId: 'manual-message',
      outcome: 'indexed',
      reason: null,
      amountSats: 210_000,
      receiptPubkey: PROVIDER_PUBKEY,
      receipt: { tags: [['bolt11', 'lnbc-existing']] },
    });
    await expect(settleInvoiceManually({ ...args, store: indexedStore })).resolves.toEqual({
      ok: false,
      reason: 'duplicate',
    });

    const raceStore = new InMemoryMessageStore();
    await raceStore.create({
      id: 'manual-message',
      accountId: 'manual-author',
      name: 'Ada',
      text: 'paid',
      createdAt: new Date(1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await seedManualInvoice(raceStore, hash);
    raceStore.recordZapReceipt = async () => false;
    await expect(settleInvoiceManually({ ...args, store: raceStore })).resolves.toEqual({
      ok: false,
      reason: 'duplicate',
    });

    const claimedStore = new InMemoryMessageStore();
    await claimedStore.create({
      id: 'manual-message',
      accountId: 'manual-author',
      name: 'Ada',
      text: 'paid',
      createdAt: new Date(1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await seedManualInvoice(claimedStore, hash);
    await claimedStore.claimZapPayment(hash, 'foreign-receipt', new Date(1));
    await expect(settleInvoiceManually({ ...args, store: claimedStore })).resolves.toEqual({
      ok: false,
      reason: 'duplicate',
    });
  });

  it('does not expose a half-recorded manual settle when indexed fiat persistence fails', async () => {
    const paymentHash = '3a'.repeat(32);
    class FailOnceIngestStore extends InMemoryMessageStore {
      failIngest = true;

      override recordZapIngest(row: ZapIngestRow): Promise<void> {
        if (this.failIngest) {
          this.failIngest = false;
          return Promise.reject(new Error('ingest persist boom'));
        }
        return super.recordZapIngest(row);
      }
    }
    const store = new FailOnceIngestStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    // A known payer, so only the hidden-note guard can keep the gift-reply away.
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await seedManualInvoice(store, paymentHash);
    const args = {
      store,
      auth,
      now: () => 2_000,
      paymentHash,
      note: 'wallet evidence',
    };

    await expect(settleInvoiceManually(args)).rejects.toThrow('ingest persist boom');
    expect(
      await store.getZapReceiptGift(manualReceiptIdForPaymentHash(paymentHash)),
    ).toBeUndefined();
    expect((await store.getById('manual-message'))?.sats).toBe(0);

    await expect(settleInvoiceManually(args)).resolves.toMatchObject({ ok: true, resumed: false });
    expect((await store.getById('manual-message'))?.sats).toBe(210_000);
    expect(
      (await store.listIndexedZapIngests()).filter(
        (row) => row.receiptId === manualReceiptIdForPaymentHash(paymentHash),
      ),
    ).toHaveLength(1);
  });

  it('propagates a failed atomic ingest write and credits once on retry', async () => {
    const paymentHash = '39'.repeat(32);
    class FailingIngestStore extends InMemoryMessageStore {
      receiptCalls = 0;
      failIngest = true;

      override recordZapReceipt(
        ...args: Parameters<InMemoryMessageStore['recordZapReceipt']>
      ): ReturnType<InMemoryMessageStore['recordZapReceipt']> {
        if (args[0] === manualReceiptIdForPaymentHash(paymentHash)) {
          this.receiptCalls += 1;
        }
        return super.recordZapReceipt(...args);
      }

      override recordZapIngest(row: ZapIngestRow): Promise<void> {
        if (this.failIngest) {
          this.failIngest = false;
          return Promise.reject(new Error('ingest persist boom'));
        }
        return super.recordZapIngest(row);
      }
    }
    const store = new FailingIngestStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await seedManualInvoice(store, paymentHash);
    const args = {
      store,
      auth,
      now: () => 2_000,
      paymentHash,
      note: 'wallet evidence',
    };

    await expect(settleInvoiceManually(args)).rejects.toThrow('ingest persist boom');
    expect((await store.getById('manual-message'))?.sats).toBe(0);
    expect(await store.listZapIngests(10)).toEqual([]);

    await expect(settleInvoiceManually(args)).resolves.toEqual({
      ok: true,
      receiptId: manualReceiptIdForPaymentHash(paymentHash),
      messageId: 'manual-message',
      amountSats: 210_000,
      resumed: false,
    });
    expect(store.receiptCalls).toBe(2);
    expect((await store.getById('manual-message'))?.sats).toBe(210_000);
    expect(
      (await store.listZapIngests(10)).some(
        (row) =>
          row.receiptId === manualReceiptIdForPaymentHash(paymentHash) && row.outcome === 'indexed',
      ),
    ).toBe(true);
  });

  it('keeps settlement successful when payer lookup throws before crediting', async () => {
    class ThrowingPayerAuthStore extends InMemoryAuthStore {
      override getAccount(id: string): Promise<Account | undefined> {
        if (id === 'manual-payer') {
          return Promise.reject(new Error('payer lookup boom'));
        }
        return super.getAccount(id);
      }
    }
    const store = new InMemoryMessageStore();
    const auth = new ThrowingPayerAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const paymentHash = '3a'.repeat(32);
    const receiptId = manualReceiptIdForPaymentHash(paymentHash);
    await seedManualInvoice(store, paymentHash);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 2_000,
      paymentHash,
      note: 'wallet evidence',
    });
    const events = warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => JSON.parse(arg) as Record<string, unknown>);
    warn.mockRestore();

    expect(result).toMatchObject({ ok: true, receiptId, resumed: false });
    expect((await store.getById('manual-message'))?.sats).toBe(210_000);
    expect(await store.listReplies('manual-message')).toEqual([]);
    expect(
      events.some(
        (event) =>
          event['event'] === 'nostr.zap.gift_reply.failed' && event['receiptId'] === receiptId,
      ),
    ).toBe(true);
  });

  it('logs notification and gift-reply failures after crediting', async () => {
    class GiftReplyBoomStore extends InMemoryMessageStore {
      failCreate = false;

      override create(
        ...args: Parameters<InMemoryMessageStore['create']>
      ): ReturnType<InMemoryMessageStore['create']> {
        if (this.failCreate) {
          return Promise.reject(new Error('gift reply boom'));
        }
        return super.create(...args);
      }
    }
    const store = new GiftReplyBoomStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const hash = '38'.repeat(32);
    await seedManualInvoice(store, hash);
    const notifications = new InMemoryNotificationStore();
    notifications.create = async () => {
      throw new Error('notify boom');
    };
    store.failCreate = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1,
      paymentHash: hash,
      note: 'evidence',
      notificationStore: notifications,
    });
    const events = warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => JSON.parse(arg) as Record<string, unknown>);
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect(events.some((event) => event['event'] === 'push.enqueue.failed')).toBe(true);
    expect(events.some((event) => event['event'] === 'nostr.zap.gift_reply.failed')).toBe(true);
    expect((await store.getById('manual-message'))?.sats).toBe(210_000);
  });
});

describe('indexZapReceipt', () => {
  it('logs and suppresses a rejected-decision persistence failure', async () => {
    class FailingDecisionStore extends InMemoryMessageStore {
      override recordZapIngest(): Promise<void> {
        return Promise.reject(new Error('decision write failed'));
      }
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      indexZapReceipt({
        store: new FailingDecisionStore(),
        messageId: 'm-rejected-decision',
        receipt: { id: 'r-rejected-decision', pubkey: 'bb'.repeat(32), tags: [] },
        providerPubkey: PROVIDER_PUBKEY,
        amountSats: 21,
      }),
    ).resolves.toBe(false);

    expect(loggedEvents(warn)).toContainEqual(
      expect.objectContaining({ event: 'nostr.zap.ingest.record_failed' }),
    );
    warn.mockRestore();
  });

  it('claims the payment hash after taking the message lock and credits under that lock', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm-locked-settlement',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const order: string[] = [];
    const withMessageLock = store.withMessageLock.bind(store);
    const claimZapPayment = store.claimZapPayment.bind(store);
    const recordZapReceipt = store.recordZapReceipt.bind(store);
    vi.spyOn(store, 'withMessageLock').mockImplementation((messageId, run) => {
      order.push('lock');
      return withMessageLock(messageId, async (locked) => {
        order.push('locked');
        return run(locked);
      });
    });
    vi.spyOn(store, 'claimZapPayment').mockImplementation((...args) => {
      order.push('claim');
      return claimZapPayment(...args);
    });
    const record = vi.spyOn(store, 'recordZapReceipt').mockImplementation((...args) => {
      order.push('record');
      return recordZapReceipt(...args);
    });

    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-locked-settlement', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 21,
      paymentHash: '20'.repeat(32),
    });

    expect(ok).toBe(true);
    expect(order).toEqual(['lock', 'locked', 'claim', 'record']);
    expect(record).toHaveBeenCalledWith(
      'r-locked-settlement',
      row.id,
      21,
      { usd: '0.01', chf: null, eur: null, php: null },
      true,
      expect.objectContaining({
        ingest: expect.objectContaining({
          receiptId: 'r-locked-settlement',
          outcome: 'indexed',
        }),
      }),
    );
    expect((await store.getById(row.id))?.sats).toBe(21);

    expect(
      await indexZapReceipt({
        store,
        messageId: row.id,
        receipt: { id: 'r-locked-settlement', pubkey: PROVIDER_PUBKEY, tags: [] },
        providerPubkey: PROVIDER_PUBKEY,
        amountSats: 21,
        paymentHash: '20'.repeat(32),
      }),
    ).toBe(false);
    expect(record).toHaveBeenCalledTimes(2);
    expect((await store.getById(row.id))?.sats).toBe(21);
    expect(await store.listZapIngests(2)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          receiptId: 'r-locked-settlement',
          outcome: 'indexed',
          reason: null,
        }),
        expect.objectContaining({
          receiptId: 'r-locked-settlement',
          outcome: 'rejected',
          reason: 'duplicate',
        }),
      ]),
    );
  });

  it('attributes an indexed receipt to the survivor read after the message lock', async () => {
    class MergedInvoiceStore extends InMemoryMessageStore {
      lookups = 0;

      override async findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPaymentHash(...args);
        this.lookups += 1;
        if (found === undefined) {
          return undefined;
        }
        return {
          ...found,
          payerAccountId: this.lookups === 1 ? 'merged-source' : 'merge-survivor',
          heart: this.lookups > 1,
          fiatPinned: true,
          amountUsd: this.lookups === 1 ? '1.00' : '2.00',
        };
      }
    }
    const store = new MergedInvoiceStore();
    const messageId = 'm-merge-before-receipt-lock';
    const paymentHash = '25'.repeat(32);
    await store.create({
      id: messageId,
      accountId: 'author',
      name: 'Ada',
      text: 'loan',
      createdAt: new Date('2026-11-13T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 100,
      goalRepayable: true,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-merge-before-receipt-lock',
      createdAt: new Date('2026-11-13T00:00:00.000Z'),
      messageId,
      payerAccountId: 'merged-source',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'merged gift' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-merge-before-receipt-lock',
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: true,
      amountUsd: '1.00',
    });
    expect((await store.findOkInvoiceByPaymentHash(paymentHash))?.payerAccountId).toBe(
      'merged-source',
    );

    await expect(
      indexZapReceipt({
        store,
        messageId,
        receipt: { id: 'r-merge-before-receipt-lock', pubkey: PROVIDER_PUBKEY, tags: [] },
        providerPubkey: PROVIDER_PUBKEY,
        amountSats: 21,
        paymentHash,
        fiat: null,
        rereadInvoice: true,
      }),
    ).resolves.toBe(true);

    expect(store.lookups).toBe(2);
    expect(await store.getZapReceiptGift('r-merge-before-receipt-lock')).toMatchObject({
      payerAccountId: 'merge-survivor',
    });
    expect((await store.getById(messageId))?.amountUsd).toBe('2.00');
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([]);
  });

  it('does not use a locked invoice that belongs to another message', async () => {
    const store = new InMemoryMessageStore();
    for (const id of ['m-locked-target', 'm-locked-other']) {
      await store.create({
        id,
        accountId: 'author',
        name: 'Ada',
        text: id,
        createdAt: new Date('2026-11-13T00:00:00.000Z'),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      });
    }
    const paymentHash = '26'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-locked-other',
      createdAt: new Date('2026-11-13T00:00:00.000Z'),
      messageId: 'm-locked-other',
      payerAccountId: 'wrong-payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-locked-other',
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });

    await expect(
      indexZapReceipt({
        store,
        messageId: 'm-locked-target',
        receipt: { id: 'r-locked-target', pubkey: PROVIDER_PUBKEY, tags: [] },
        providerPubkey: PROVIDER_PUBKEY,
        amountSats: 21,
        paymentHash,
        payerAccountId: 'fallback-payer',
        fiat: null,
        rereadInvoice: true,
      }),
    ).resolves.toBe(true);

    expect(await store.getZapReceiptGift('r-locked-target')).toMatchObject({
      payerAccountId: 'fallback-payer',
    });
  });

  it('keeps close behind the locked payer and fiat receipt snapshot', async () => {
    let releaseCredit = (): void => undefined;
    const creditGate = new Promise<void>((resolve) => {
      releaseCredit = resolve;
    });
    let creditStored = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      creditStored = resolve;
    });
    class PausedCreditStore extends InMemoryMessageStore {
      override async recordZapReceipt(
        ...args: Parameters<InMemoryMessageStore['recordZapReceipt']>
      ): Promise<boolean> {
        const added = await super.recordZapReceipt(...args);
        if (args[0] === 'r-atomic-close') {
          creditStored();
          await creditGate;
        }
        return added;
      }
    }
    const store = new PausedCreditStore();
    const row = await store.create({
      id: 'm-atomic-close',
      accountId: 'author',
      name: 'Ada',
      text: 'loan',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 100,
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: null,
      goalCurrency: 'USD',
      goalAmount: '1.00',
    });
    const indexing = indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-atomic-close', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 21,
      paymentHash: '24'.repeat(32),
      payerAccountId: 'giver',
      fiat: { usd: '0.21', chf: null, eur: null, php: null },
    });
    await started;

    let closeEntered = false;
    const closeSnapshot = store.withMessageLock(row.id, async (locked) => {
      closeEntered = true;
      const closed = await locked.closeCredit(row.id, new Date('2026-11-12T12:00:00.000Z'), true);
      return { closed, payers: await locked.previewCreditPayerSnapshot(row.id, 'USD') };
    });
    await Promise.resolve();
    const enteredBeforeRelease = closeEntered;

    releaseCredit();
    await expect(indexing).resolves.toBe(true);
    expect(enteredBeforeRelease).toBe(false);
    await expect(closeSnapshot).resolves.toMatchObject({
      closed: { fundedAt: expect.any(Date), closedAt: expect.any(Date) },
      payers: [{ accountId: 'giver', sats: 21, units: 21n }],
    });
  });

  it('does not credit a payment hash claimed by another receipt', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm-foreign-settlement',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const paymentHash = '21'.repeat(32);
    await store.claimZapPayment(paymentHash, 'another-receipt', new Date(0));
    const record = vi.spyOn(store, 'recordZapReceipt');

    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-foreign-settlement', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 21,
      paymentHash,
    });

    expect(ok).toBe(false);
    expect(record).not.toHaveBeenCalled();
    expect((await store.getById(row.id))?.sats).toBe(0);
    expect((await store.listZapIngests(1))[0]?.reason).toBe('settled');
  });

  it('returns false for rejected settlements with and without a locked payer id', async () => {
    const results: boolean[] = [];

    for (const [index, lockedPayerAccountId] of ['locked-payer', undefined].entries()) {
      const store = new InMemoryMessageStore();
      const messageId = `m-rejected-locked-payer-${index}`;
      const paymentHash = `${27 + index}`.repeat(32);
      await store.create({
        id: messageId,
        accountId: 'author',
        name: 'Ada',
        text: 'hi',
        createdAt: new Date('2026-11-13T00:00:00.000Z'),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      });
      if (lockedPayerAccountId !== undefined) {
        await store.recordInvoiceAttempt({
          id: 'inv-rejected-locked-payer',
          createdAt: new Date('2026-11-13T00:00:00.000Z'),
          messageId,
          payerAccountId: lockedPayerAccountId,
          authorAccountId: 'author',
          amountSats: 21,
          lightningAddress: null,
          zapRequest: null,
          result: 'ok',
          httpStatus: 200,
          pr: 'lnbc-rejected-locked-payer',
          paymentHash,
          description: null,
          descriptionHash: null,
          isNip57Invoice: true,
          lnurlResponse: null,
        });
      }
      await store.claimZapPayment(paymentHash, 'another-receipt', new Date(0));

      results.push(
        await indexZapReceipt({
          store,
          messageId,
          receipt: {
            id: `r-rejected-locked-payer-${index}`,
            pubkey: PROVIDER_PUBKEY,
            tags: [],
          },
          providerPubkey: PROVIDER_PUBKEY,
          amountSats: 21,
          paymentHash,
          fiat: null,
          rereadInvoice: true,
        }),
      );
    }

    expect(results).toEqual([false, false]);
  });

  it('adds sats when the provider pubkey matches', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r1', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 21,
    });
    expect(ok).toBe(true);
    expect((await store.getById(row.id))?.sats).toBe(21);
  });

  function spotFetch(amount: string): FetchFn {
    return async () =>
      new Response(JSON.stringify({ data: { amount } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
  }

  it('freezes spot crosses onto the zapped note and the ingest row', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm-spot',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-spot', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 1000,
      fetchImpl: spotFetch('100000'),
      now: () => Date.parse('2026-06-01T12:00:00.000Z'),
      fiatRates: new InMemoryFiatStore({
        '2026-06-01': { CHF: '0.80', EUR: '0.90', PHP: '50' },
      }),
    });
    expect(ok).toBe(true);
    expect((await store.getById(row.id))?.amountUsd).toBe('1.00');
    expect((await store.getById(row.id))?.amountChf).toBe('0.80');
    expect((await store.listZapIngests(5))[0]?.amountUsd).toBe('1.00');
    expect((await store.listZapIngests(5))[0]?.amountChf).toBe('0.80');
  });

  it('freezes USD with empty crosses when the rate book has no day', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm-empty-cross',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-empty-cross', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 1000,
      fetchImpl: spotFetch('100000'),
      now: () => Date.parse('2026-06-01T12:00:00.000Z'),
      fiatRates: new InMemoryFiatStore(),
    });
    expect(ok).toBe(true);
    expect((await store.getById(row.id))?.amountUsd).toBe('1.00');
    expect((await store.getById(row.id))?.amountChf).toBeNull();
  });

  it('still freezes USD when ensureDays throws', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm-fx-down',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-fx-down', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 1000,
      fetchImpl: spotFetch('100000'),
      fiatRates: {
        ensureDays: async () => {
          throw new Error('frankfurter down');
        },
      },
    });
    expect(ok).toBe(true);
    expect((await store.getById(row.id))?.amountUsd).toBe('1.00');
    expect((await store.getById(row.id))?.amountChf).toBeNull();
  });

  it('indexes the zap with null fiat when the spot text cannot be priced', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm-bad-spot',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-bad-spot', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 1000,
      fetchImpl: spotFetch('1e2'),
    });
    expect(ok).toBe(true);
    expect((await store.getById(row.id))?.sats).toBe(1000);
    expect((await store.getById(row.id))?.amountUsd).toBeNull();
  });

  it('returns false on duplicate receipt id without adding sats again', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-dup', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 21,
    });
    const dup = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-dup', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 21,
    });
    expect(dup).toBe(false);
    expect((await store.getById(row.id))?.sats).toBe(21);
  });

  it('rejects a mismatched provider pubkey', async () => {
    const store = new InMemoryMessageStore();
    const ok = await indexZapReceipt({
      store,
      messageId: 'm1',
      receipt: { id: 'r2', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: 'bb'.repeat(32),
      amountSats: 21,
    });
    expect(ok).toBe(false);
  });

  it('matches provider pubkeys case-insensitively', async () => {
    const store = new InMemoryMessageStore();
    const row = await store.create({
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const ok = await indexZapReceipt({
      store,
      messageId: row.id,
      receipt: { id: 'r-case', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY.toUpperCase(),
      amountSats: 21,
    });
    expect(ok).toBe(true);
    expect((await store.getById(row.id))?.sats).toBe(21);
  });

  it('rejects a non-positive amount', async () => {
    const store = new InMemoryMessageStore();
    const ok = await indexZapReceipt({
      store,
      messageId: 'm1',
      receipt: { id: 'r3', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 0,
    });
    expect(ok).toBe(false);
  });

  it('rejects a non-integer amount', async () => {
    const store = new InMemoryMessageStore();
    const ok = await indexZapReceipt({
      store,
      messageId: 'm1',
      receipt: { id: 'r4', pubkey: PROVIDER_PUBKEY, tags: [] },
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 1.5,
    });
    expect(ok).toBe(false);
  });
});

describe('indexOpenZapReceipts', () => {
  it('creates one clamped external gift reply and rejects a replayed zap request id', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'external-author',
      lightningAddress: 'external-author@example.com',
    });
    const secret = generateSecretKey();
    const first = externalZapFixture({
      receiptId: 'external-receipt-one',
      bolt11: 'lnbc-external-one',
      createdAt: 1_800_000_000,
      secret,
    });
    const replay = externalZapFixture({
      receiptId: 'external-receipt-two',
      bolt11: 'lnbc-external-two',
      createdAt: 1_800_000_100,
      secret,
      description: first.description,
    });
    expect(replay.requestId).toBe(first.requestId);
    const paymentHashes = new Map([
      ['lnbc-external-one', '31'.repeat(32)],
      ['lnbc-external-two', '32'.repeat(32)],
    ]);
    mockedDecode.mockImplementation((bolt11) => ({
      paymentHash: paymentHashes.get(bolt11) ?? '33'.repeat(32),
      amountMsat: 21_000,
    }));
    mockedInspect.mockImplementation((bolt11) => ({
      paymentHash: paymentHashes.get(bolt11) ?? '33'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: first.descriptionHash,
      expirySeconds: null,
    }));
    const querier = new RecordingQuerier();
    querier.events = [first.receipt, replay.receipt];
    const nowMs = 1_700_000_200_000;
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => nowMs,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      fiatRates: new InMemoryFiatStore(),
    });
    expect((await store.getById(parentId))?.sats).toBe(42);
    expect(await store.listZapperPubkeys()).toEqual([first.pubkey]);
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      accountId: null,
      authorPubkey: first.pubkey,
      text: 'external gift',
      sats: 21,
      nostrPublishState: 'skipped',
    });
    expect(replies[0]?.createdAt.getTime()).toBe(nowMs);
    expect((await store.getZapReceiptGift('external-receipt-one'))?.zapRequestId).toBe(
      first.requestId,
    );
    expect(await store.getZapReceiptGift('external-receipt-two')).toMatchObject({
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
    });
  });

  it('credits the sats of a zap signed by a retired member key (KEK rotation) without an outside zapper', async () => {
    const fixture = externalZapFixture({
      receiptId: 'retired-key-live-receipt',
      bolt11: 'lnbc-retired-key-live',
      createdAt: 1_800_000_000,
    });
    class RetiredSignerAuthStore extends InMemoryAuthStore {
      readonly retiredLookups: string[] = [];

      override async isRetiredNostrPubkey(pubkey: string): Promise<boolean> {
        this.retiredLookups.push(pubkey);
        return pubkey === fixture.pubkey;
      }
    }
    const store = new InMemoryMessageStore();
    const auth = new RetiredSignerAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'retired-key-live-author',
      lightningAddress: 'retired-key-live-author@example.com',
      messageId: 'retired-key-live-parent',
    });
    mockedDecode.mockReturnValue({ paymentHash: '98'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '98'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      fiatRates: new InMemoryFiatStore(),
    });
    expect(auth.retiredLookups).toContain(fixture.pubkey);
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listZapperPubkeys()).toEqual([]);
    expect(await store.listReplies(parentId)).toEqual([]);
    expect(await store.getZapReceiptGift('retired-key-live-receipt')).toMatchObject({
      payerAccountId: null,
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
    });
  });

  it('keeps a replayed zap request rejected on a later tick', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'external-replay-later-author',
      lightningAddress: 'external-replay-later-author@example.com',
      messageId: 'external-replay-later-parent',
    });
    const secret = generateSecretKey();
    const first = externalZapFixture({
      receiptId: 'external-replay-later-receipt-one',
      bolt11: 'lnbc-external-replay-later-one',
      createdAt: 1_800_000_200,
      secret,
    });
    const replay = externalZapFixture({
      receiptId: 'external-replay-later-receipt-two',
      bolt11: 'lnbc-external-replay-later-two',
      createdAt: 1_800_000_300,
      secret,
      description: first.description,
    });
    expect(replay.requestId).toBe(first.requestId);
    const paymentHashes = new Map([
      ['lnbc-external-replay-later-one', '71'.repeat(32)],
      ['lnbc-external-replay-later-two', '72'.repeat(32)],
    ]);
    mockedDecode.mockImplementation((bolt11) => ({
      paymentHash: paymentHashes.get(bolt11) ?? '73'.repeat(32),
      amountMsat: 21_000,
    }));
    mockedInspect.mockImplementation((bolt11) => ({
      paymentHash: paymentHashes.get(bolt11) ?? '73'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: first.descriptionHash,
      expirySeconds: null,
    }));
    const querier = new RecordingQuerier();
    querier.events = [first.receipt, replay.receipt];
    const nowMs = 1_700_000_300_000;
    mockedVerifiedExternalZapRequest.mockClear();
    const writes = [
      vi.spyOn(store, 'claimZapPayment'),
      vi.spyOn(store, 'recordZapReceipt'),
      vi.spyOn(store, 'recordZapIngest'),
      vi.spyOn(store, 'addSats'),
      vi.spyOn(store, 'recordZapper'),
      vi.spyOn(store, 'attributeZapReceipt'),
      vi.spyOn(store, 'updateZapReceiptGift'),
      vi.spyOn(store, 'create'),
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => nowMs,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(42);
    expect(await store.listZapperPubkeys()).toEqual([first.pubkey]);
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      accountId: null,
      authorPubkey: first.pubkey,
      text: 'external gift',
      sats: 21,
      nostrPublishState: 'skipped',
    });
    expect(replies[0]?.createdAt.getTime()).toBe(nowMs);
    expect((await store.getZapReceiptGift(first.receipt.id))?.zapRequestId).toBe(first.requestId);
    expect(await store.getZapReceiptGift(replay.receipt.id)).toMatchObject({
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
    });
    const writesAfterFirstTick = writes.map((spy) => spy.mock.calls.length);
    const verificationsAfterFirstTick = mockedVerifiedExternalZapRequest.mock.calls.length;

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => nowMs,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(42);
    expect(await store.listZapperPubkeys()).toEqual([first.pubkey]);
    expect(await store.listReplies(parentId)).toHaveLength(1);
    expect(await store.getZapReceiptGift(replay.receipt.id)).toMatchObject({
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
    });
    expect(writes.map((spy) => spy.mock.calls.length)).toEqual(writesAfterFirstTick);
    expect(mockedVerifiedExternalZapRequest).toHaveBeenCalledTimes(verificationsAfterFirstTick);
  });

  it('remembers a below-minimum external receipt without writes or re-verification', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'external-below-minimum-author',
      lightningAddress: 'external-below-minimum@example.com',
    });
    const fixture = externalZapFixture({
      receiptId: 'external-below-minimum-receipt',
      bolt11: 'lnbc-external-below-minimum',
    });
    await store.recordZapReceipt(fixture.receipt.id, parentId, 0, null);
    mockedDecode.mockReturnValue({ paymentHash: '74'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '74'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];
    mockedVerifiedExternalZapRequest.mockClear();
    const recordZapper = vi.spyOn(store, 'recordZapper');
    const writes = [
      vi.spyOn(store, 'claimZapPayment'),
      vi.spyOn(store, 'recordZapReceipt'),
      vi.spyOn(store, 'recordZapIngest'),
      vi.spyOn(store, 'addSats'),
      recordZapper,
      vi.spyOn(store, 'attributeZapReceipt'),
      vi.spyOn(store, 'updateZapReceiptGift'),
      vi.spyOn(store, 'create'),
    ];

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_300_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(await store.getZapReceiptGift(fixture.receipt.id)).toMatchObject({
      sats: 0,
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
    });
    expect(recordZapper).not.toHaveBeenCalled();
    const writesAfterFirstTick = writes.map((spy) => spy.mock.calls.length);
    const verificationsAfterFirstTick = mockedVerifiedExternalZapRequest.mock.calls.length;
    expect(verificationsAfterFirstTick).toBe(1);

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_300_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(writes.map((spy) => spy.mock.calls.length)).toEqual(writesAfterFirstTick);
    expect(mockedVerifiedExternalZapRequest).toHaveBeenCalledTimes(verificationsAfterFirstTick);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('evicts the oldest terminal external receipt after 10,000 remembered ids', async () => {
    const fillerFixture = externalZapFixture({
      receiptId: 'terminal-external-filler',
      bolt11: 'lnbc-terminal-external-filler',
    });
    const parentId = 'terminal-external-bound-parent';
    const backfillRows = Array.from({ length: 10_000 }, (_, index) => {
      const receiptId = `terminal-external-filler-${index.toString().padStart(5, '0')}`;
      return backfillRow(receiptId, { ...fillerFixture.receipt, id: receiptId }, parentId);
    });
    const store = new BackfillRowsStore(backfillRows);
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'terminal-external-bound-author',
      lightningAddress: 'terminal-external-bound@example.com',
      messageId: parentId,
    });
    for (const row of backfillRows) {
      await store.recordZapReceipt(row.receiptEventId, parentId, row.sats, null);
    }
    const oldest = externalZapFixture({
      receiptId: 'terminal-external-oldest',
      bolt11: 'lnbc-terminal-external-oldest',
    });
    await store.recordZapReceipt(oldest.receipt.id, parentId, 0, null);
    mockedDecode.mockReturnValue({ paymentHash: '75'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '75'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: oldest.descriptionHash,
      expirySeconds: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [oldest.receipt];
    mockedVerifiedExternalZapRequest.mockClear();

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_300_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    const claimedRequestReceiptId = 'terminal-external-claimed-request';
    await store.recordZapReceipt(claimedRequestReceiptId, parentId, 21, null);
    await expect(
      store.attributeZapReceipt(claimedRequestReceiptId, {
        payerPubkey: fillerFixture.pubkey,
        zapRequestId: fillerFixture.requestId,
        comment: '',
      }),
    ).resolves.toBe(true);
    await store.updateZapReceiptGift(claimedRequestReceiptId, { payerPubkey: null });

    const originalVerification = mockedVerifiedExternalZapRequest.getMockImplementation();
    if (originalVerification === undefined) {
      throw new Error('expected wrapped external verifier');
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockedVerifiedExternalZapRequest.mockReturnValue({
      pubkey: fillerFixture.pubkey,
      requestId: fillerFixture.requestId,
      content: '',
    });
    try {
      await expect(
        backfillExternalZappers(store, {
          auth,
          querier: new RecordingQuerier(),
          urls: URLS,
          timeoutMs: 50,
          now: () => 1_700_000_300_000,
        }),
      ).resolves.toBe(10_000);
    } finally {
      mockedVerifiedExternalZapRequest.mockImplementation(originalVerification);
      warn.mockRestore();
    }
    // 1 oldest + 10,000 colliding fillers = 10,001 additions, so the oldest is evicted.
    mockedVerifiedExternalZapRequest.mockClear();

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_300_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(mockedVerifiedExternalZapRequest).toHaveBeenCalledTimes(1);
  });

  it('records one entitlement across ticks while attributing two external gifts', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const firstNoteEventId = '81'.repeat(32);
    const secondNoteEventId = '82'.repeat(32);
    const firstParentId = await seedStore({
      store,
      auth,
      accountId: 'same-external-zapper-author',
      eventId: firstNoteEventId,
      lightningAddress: 'same-external-zapper@example.com',
      messageId: 'same-external-zapper-parent-one',
    });
    const secondParentId = await seedStore({
      store,
      auth,
      accountId: 'same-external-zapper-author',
      eventId: secondNoteEventId,
      messageId: 'same-external-zapper-parent-two',
      createAccount: false,
    });
    const secret = generateSecretKey();
    const first = externalZapFixture({
      receiptId: 'same-external-zapper-receipt-one',
      bolt11: 'lnbc-same-external-zapper-one',
      noteEventId: firstNoteEventId,
      secret,
    });
    const second = externalZapFixture({
      receiptId: 'same-external-zapper-receipt-two',
      bolt11: 'lnbc-same-external-zapper-two',
      noteEventId: secondNoteEventId,
      secret,
    });
    expect(second.pubkey).toBe(first.pubkey);
    const paymentHashes = new Map([
      ['lnbc-same-external-zapper-one', '83'.repeat(32)],
      ['lnbc-same-external-zapper-two', '84'.repeat(32)],
    ]);
    const descriptionHashes = new Map([
      ['lnbc-same-external-zapper-one', first.descriptionHash],
      ['lnbc-same-external-zapper-two', second.descriptionHash],
    ]);
    mockedDecode.mockImplementation((bolt11) => ({
      paymentHash: paymentHashes.get(bolt11) ?? '85'.repeat(32),
      amountMsat: 21_000,
    }));
    mockedInspect.mockImplementation((bolt11) => ({
      paymentHash: paymentHashes.get(bolt11) ?? '85'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: descriptionHashes.get(bolt11) ?? null,
      expirySeconds: null,
    }));
    const querier = new RecordingQuerier();
    const recordZapper = vi.spyOn(store, 'recordZapper');
    const deps = {
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_300_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    };

    querier.events = [first.receipt];
    await ingest(deps);
    querier.events = [second.receipt];
    await ingest(deps);

    expect(recordZapper).toHaveBeenCalledTimes(1);
    expect(recordZapper).toHaveBeenCalledWith(
      first.pubkey,
      first.receipt.id,
      new Date(1_700_000_300_000),
    );
    expect(await store.getZapReceiptGift(first.receipt.id)).toMatchObject({
      payerPubkey: first.pubkey,
      zapRequestId: first.requestId,
    });
    expect(await store.getZapReceiptGift(second.receipt.id)).toMatchObject({
      payerPubkey: second.pubkey,
      zapRequestId: second.requestId,
    });
    expect(await store.listReplies(firstParentId)).toHaveLength(1);
    expect(await store.listReplies(secondParentId)).toHaveLength(1);
  });

  it('keeps strictly invalid external attribution anonymous while crediting sats', async () => {
    const cases = [
      { name: 'description hash', requestEventId: NOTE_EVENT_ID, amount: '21000', badHash: true },
      { name: 'e tag', requestEventId: '12'.repeat(32), amount: '21000', badHash: false },
      { name: 'amount', requestEventId: NOTE_EVENT_ID, amount: '22000', badHash: false },
    ] as const;
    for (const [index, row] of cases.entries()) {
      const store = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      const parentId = await seedStore({
        store,
        auth,
        accountId: `invalid-external-author-${index}`,
        lightningAddress: `invalid-${index}@example.com`,
      });
      const fixture = externalZapFixture({
        receiptId: `invalid-external-${index}`,
        bolt11: `lnbc-invalid-${index}`,
        requestNoteEventId: row.requestEventId,
        amount: row.amount,
      });
      mockedDecode.mockReturnValue({ paymentHash: `${40 + index}`.repeat(32), amountMsat: 21_000 });
      mockedInspect.mockReturnValue({
        paymentHash: `${40 + index}`.repeat(32),
        amountMsat: 21_000,
        description: null,
        descriptionHash: row.badHash ? '00'.repeat(32) : fixture.descriptionHash,
        expirySeconds: null,
      });
      const querier = new RecordingQuerier();
      querier.events = [fixture.receipt];
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => 1_700_000_200_000,
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      });
      expect((await store.getById(parentId))?.sats, row.name).toBe(21);
      expect(await store.listZapperPubkeys(), row.name).toEqual([]);
      expect(await store.listReplies(parentId), row.name).toEqual([]);
      expect((await store.getZapReceiptGift(fixture.receipt.id))?.payerPubkey, row.name).toBeNull();
    }
  });

  it('credits and attributes a blocked external zap once without a visible gift reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'blocked-external-author',
      lightningAddress: 'blocked-external@example.com',
    });
    const fixture = externalZapFixture({
      receiptId: 'blocked-external-receipt',
      bolt11: 'lnbc-blocked-external',
    });
    await store.blockPubkeyAndHideRows(fixture.pubkey, new Date(1), 'staff', 'blocked-message');
    mockedDecode.mockReturnValue({ paymentHash: '51'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '51'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];
    mockedVerifiedExternalZapRequest.mockClear();
    const recordZapper = vi.spyOn(store, 'recordZapper');
    const writes = [
      vi.spyOn(store, 'claimZapPayment'),
      vi.spyOn(store, 'recordZapReceipt'),
      vi.spyOn(store, 'recordZapIngest'),
      vi.spyOn(store, 'addSats'),
      recordZapper,
      vi.spyOn(store, 'attributeZapReceipt'),
      vi.spyOn(store, 'updateZapReceiptGift'),
      vi.spyOn(store, 'create'),
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listZapperPubkeys()).toEqual([fixture.pubkey]);
    expect(await store.listReplies(parentId)).toEqual([]);
    expect(await store.getZapReceiptGift(fixture.receipt.id)).toMatchObject({
      payerPubkey: null,
      zapRequestId: fixture.requestId,
      giftReplyId: null,
    });
    const writesAfterFirstTick = writes.map((spy) => spy.mock.calls.length);
    const verificationsAfterFirstTick = mockedVerifiedExternalZapRequest.mock.calls.length;
    await store.unblockPubkeyByMessage('blocked-message');
    expect(await store.listBlockedPubkeys()).toEqual([]);

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(writes.map((spy) => spy.mock.calls.length)).toEqual(writesAfterFirstTick);
    expect(mockedVerifiedExternalZapRequest).toHaveBeenCalledTimes(verificationsAfterFirstTick);
    expect(recordZapper).toHaveBeenCalledTimes(1);
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('lets an in-flight block win before a live external gift reply is created', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'live-block-race-author',
      lightningAddress: 'live-block-race@example.com',
    });
    const fixture = externalZapFixture({
      receiptId: 'live-block-race-receipt',
      bolt11: 'lnbc-live-block-race',
    });
    mockedDecode.mockReturnValue({ paymentHash: '52'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '52'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    mockedVerifiedExternalZapRequest.mockClear();
    let releaseProfile: () => void = () => {};
    const profileHeld = new Promise<void>((resolve) => {
      releaseProfile = resolve;
    });
    let enterProfile: () => void = () => {};
    const profileEntered = new Promise<void>((resolve) => {
      enterProfile = resolve;
    });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];
    let queryCount = 0;
    querier.query = async (): Promise<NostrEventFrame[]> => {
      queryCount += 1;
      if (queryCount === 1) {
        return querier.events;
      }
      enterProfile();
      await profileHeld;
      return [];
    };

    const pending = ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    await profileEntered;
    await store.blockPubkeyAndHideRows(
      fixture.pubkey,
      new Date(1_700_000_200_000),
      'live-block-race-staff',
      'live-block-race-message',
    );
    releaseProfile();
    await pending;

    expect(await store.listReplies(parentId)).toEqual([]);
    expect(await store.getZapReceiptGift(fixture.receipt.id)).toMatchObject({
      payerPubkey: null,
      giftReplyId: null,
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
  });

  it('keeps a dequeued external receipt inert when the receipt is delivered again', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const topId = await seedStore({
      store,
      auth,
      accountId: 'reply-zap-author',
      eventId: '61'.repeat(32),
      lightningAddress: 'reply-zap@example.com',
      messageId: 'reply-zap-top',
    });
    await store.create({
      id: 'reply-zap-child',
      accountId: 'reply-zap-author',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-08-28T00:01:00Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: topId,
      eventId: NOTE_EVENT_ID,
    });
    const fixture = externalZapFixture({
      receiptId: 'reply-zap-receipt',
      bolt11: 'lnbc-reply-zap',
    });
    mockedDecode.mockReturnValue({ paymentHash: '62'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: '62'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];
    const giftWrites = vi.spyOn(store, 'updateZapReceiptGift');
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById('reply-zap-child'))?.sats).toBe(0);
    expect((await store.getById('reply-zap-child'))?.receivedSats).toBe(21);
    expect(await store.listReplies('reply-zap-child')).toEqual([]);
    expect(await store.listZapperPubkeys()).toEqual([fixture.pubkey]);
    expect(await store.getZapReceiptGift(fixture.receipt.id)).toMatchObject({
      payerPubkey: null,
      zapRequestId: fixture.requestId,
      giftReplyId: null,
    });
    const writesAfterDequeue = giftWrites.mock.calls.length;

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(giftWrites).toHaveBeenCalledTimes(writesAfterDequeue);
    expect(await store.listReplies('reply-zap-child')).toEqual([]);
  });

  it('does nothing when urls is empty', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-urls-empty',
      lightningAddress: 'zap-urls-empty@example.com',
    });
    await ingest({
      store,
      auth,
      querier,
      urls: [],
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    expect(querier.calls).toEqual([]);
  });

  it('does not query when only unsigned or empty eventId rows exist', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-unsigned',
      eventId: null,
      lightningAddress: 'zap-unsigned@example.com',
      messageId: 'm-unsigned',
    });
    await seedStore({
      store,
      auth,
      accountId: 'acc-empty-eid',
      eventId: '',
      lightningAddress: 'zap-empty-eid@example.com',
      messageId: 'm-empty-eid',
    });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    expect(querier.calls).toEqual([]);
  });

  it('chunks 21 distinct event ids into two queries of 20 then 1', async () => {
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await auth.createAccount({
      id: 'acc-chunk',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    const firstId = `${'01'.repeat(31)}00`;
    const rows: MessageRow[] = [];
    for (let i = 0; i < 21; i += 1) {
      const eventId = `${'01'.repeat(31)}${i.toString(16).padStart(2, '0')}`;
      rows.push({
        id: `m-chunk-${i}`,
        accountId: 'acc-chunk',
        name: 'Ada',
        text: `n${i}`,
        createdAt: new Date(Date.UTC(2026, 7, 28, 0, 0, i)),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        eventId,
      });
    }
    // Seed a duplicate eventId (create() is unique) so seen.has is covered.
    rows.push({
      id: 'm-chunk-dup',
      accountId: 'acc-chunk',
      name: 'Ada',
      text: 'dup',
      createdAt: new Date(Date.UTC(2026, 7, 28, 0, 0, 22)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: firstId,
    });
    // Child with the same eventId so reply collection dedups via `seen`.
    rows.push({
      id: 'm-chunk-child-dup',
      accountId: 'acc-chunk',
      name: 'Ada',
      text: 'child-dup',
      createdAt: new Date(Date.UTC(2026, 7, 28, 0, 0, 23)),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'm-chunk-0',
      eventId: firstId,
    });
    const store = new InMemoryMessageStore(rows);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    expect(querier.calls).toHaveLength(2);
    const firstFilter = querier.calls[0]?.filter as {
      '#e': string[];
      kinds: number[];
      limit: number;
    };
    expect(firstFilter.kinds).toEqual([9735]);
    expect(firstFilter.limit).toBe(200);
    expect(firstFilter['#e']).toHaveLength(20);
    expect((querier.calls[1]?.filter as { '#e': string[] })['#e']).toHaveLength(1);
  });

  it('skips kind 1, empty id/pubkey, and non-string id/pubkey', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-skip',
      lightningAddress: 'zap-skip@example.com',
    });
    querier.events = [
      {
        id: 'skip-kind1',
        pubkey: PROVIDER_PUBKEY,
        kind: 1,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc'],
        ],
      },
      {
        id: '',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc'],
        ],
      },
      {
        id: 'skip-empty-pk',
        pubkey: '',
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc'],
        ],
      },
      {
        id: 1,
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc'],
        ],
      } as unknown as NostrEventFrame,
      {
        id: 'skip-num-pk',
        pubkey: 1,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc'],
        ],
      } as unknown as NostrEventFrame,
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
  });

  it('does not increment sats when the receipt has no e tag', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-no-e',
      lightningAddress: 'zap-no-e@example.com',
    });
    querier.events = [
      {
        id: 'r-no-e',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [['bolt11', 'lnbc']],
      },
      {
        id: 'r-empty-e',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', ''],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(2);
    expect(ingests.every((row) => row.outcome === 'rejected' && row.reason === 'event')).toBe(true);
  });

  it('does not increment sats for an unknown e-tag event id', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-unknown-e',
      lightningAddress: 'zap-unknown-e@example.com',
    });
    querier.events = [
      {
        id: 'r-unknown',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', 'ff'.repeat(32)],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('rejected');
    expect(ingests[0]?.reason).toBe('event');
    expect(ingests[0]?.noteEventId).toBe('ff'.repeat(32));
  });

  it('does not increment sats without bolt11 or when decodeBolt11 returns null', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-bolt11',
      lightningAddress: 'zap-bolt11@example.com',
    });
    querier.events = [
      {
        id: 'r-no-bolt11',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [['e', NOTE_EVENT_ID]],
      },
      {
        id: 'r-bad-bolt11',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-bad'],
        ],
      },
    ];
    mockedDecode.mockReturnValue(null);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(2);
    expect(ingests.every((row) => row.outcome === 'rejected' && row.reason === 'bolt11')).toBe(
      true,
    );
  });

  it('does not increment sats when bolt11 tag value is empty', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-empty-bolt11',
      lightningAddress: 'zap-empty-bolt11@example.com',
    });
    querier.events = [
      {
        id: 'r-empty-bolt11',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', ''],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
  });

  it('does not increment sats when amountMsat floors below 1 sat', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-amt',
      lightningAddress: 'zap-amt@example.com',
    });
    querier.events = [
      {
        id: 'r-amt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-dust'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 500 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
  });

  it('does not increment sats when lightningAddress is null or blank', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-null-addr',
      eventId: `${'ee'.repeat(31)}01`,
      lightningAddress: null,
      messageId: 'm-null-addr',
    });
    await seedStore({
      store,
      auth,
      accountId: 'acc-blank-addr',
      eventId: `${'ee'.repeat(31)}02`,
      lightningAddress: '   ',
      messageId: 'm-blank-addr',
    });
    querier.events = [
      {
        id: 'r-null-addr',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', `${'ee'.repeat(31)}01`],
          ['bolt11', 'lnbc'],
        ],
      },
      {
        id: 'r-blank-addr',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', `${'ee'.repeat(31)}02`],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById('m-null-addr'))?.sats).toBe(0);
    expect((await store.getById('m-blank-addr'))?.sats).toBe(0);
  });

  it('does not increment sats when the author account is missing', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-missing',
      lightningAddress: 'zap-missing@example.com',
      createAccount: false,
    });
    querier.events = [
      {
        id: 'r-missing',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
  });

  it('does not increment sats when the message has no author accountId', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    const eventId = 'da'.repeat(32);
    await store.create({
      id: 'm-damus-author',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'hi',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId,
    });
    querier.events = [
      {
        id: 'r-damus-author',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', eventId],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById('m-damus-author'))?.sats).toBe(0);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('rejected');
    expect(ingests[0]?.reason).toBe('author');
    expect(ingests[0]?.messageId).toBe('m-damus-author');
  });

  it('does not increment sats when LNURL fetch fails or lacks zap fields', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-fetch500',
      eventId: `${'ee'.repeat(31)}10`,
      lightningAddress: 'zap-fetch500@example.com',
      messageId: 'm-fetch500',
    });
    await seedStore({
      store,
      auth,
      accountId: 'acc-no-allows',
      eventId: `${'ee'.repeat(31)}11`,
      lightningAddress: 'zap-no-allows@example.com',
      messageId: 'm-no-allows',
    });
    await seedStore({
      store,
      auth,
      accountId: 'acc-no-npk',
      eventId: `${'ee'.repeat(31)}12`,
      lightningAddress: 'zap-no-npk@example.com',
      messageId: 'm-no-npk',
    });
    querier.events = [
      {
        id: 'r-fetch500',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', `${'ee'.repeat(31)}10`],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    expect((await store.getById('m-fetch500'))?.sats).toBe(0);

    querier.events = [
      {
        id: 'r-no-allows',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', `${'ee'.repeat(31)}11`],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    const noAllowsFetch: FetchFn = async () =>
      new Response(
        JSON.stringify({
          callback: 'https://example.com/lnurlp/callback',
          minSendable: 1000,
          maxSendable: 10_000_000,
          allowsNostr: false,
          nostrPubkey: PROVIDER_PUBKEY,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: noAllowsFetch,
    });
    expect((await store.getById('m-no-allows'))?.sats).toBe(0);

    querier.events = [
      {
        id: 'r-no-npk',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', `${'ee'.repeat(31)}12`],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    const missingNpkFetch: FetchFn = async () =>
      new Response(
        JSON.stringify({
          callback: 'https://example.com/lnurlp/callback',
          minSendable: 1000,
          maxSendable: 10_000_000,
          allowsNostr: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: missingNpkFetch,
    });
    expect((await store.getById('m-no-npk'))?.sats).toBe(0);
  });

  it('does not increment sats when LNURL nostrPubkey is empty', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-empty-npk',
      lightningAddress: 'zap-empty-npk@example.com',
    });
    querier.events = [
      {
        id: 'r-empty-npk',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    const emptyNpkFetch: FetchFn = async () =>
      new Response(
        JSON.stringify({
          callback: 'https://example.com/lnurlp/callback',
          minSendable: 1000,
          maxSendable: 10_000_000,
          allowsNostr: true,
          nostrPubkey: '',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: emptyNpkFetch,
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
  });

  it('indexes a valid receipt for 21 sats', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'acc-ok',
      lightningAddress: 'zap-ok@example.com',
    });
    querier.events = [
      {
        id: 'r-ok',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-ok'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(21);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('indexed');
    expect(ingests[0]?.reason).toBeNull();
    expect(ingests[0]?.amountSats).toBe(21);
    expect(ingests[0]?.messageId).toBe(messageId);
    expect(ingests[0]?.receiptId).toBe('r-ok');
  });

  it('records one ingest when the same receipt is seen again', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await seedStore({
      store,
      auth,
      accountId: 'acc-dup',
      lightningAddress: 'zap-dup@example.com',
    });
    querier.events = [
      {
        id: 'r-dup',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-dup'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(21);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('indexed');
    expect(ingests[0]?.reason).toBeNull();
  });

  it('credits a second receipt for a legacy indexed payment when the backfill is omitted', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'legacy-control-author',
      messageId: 'legacy-message',
      lightningAddress: 'legacy-control@example.com',
    });
    const paymentHash = '27'.repeat(32);
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await store.recordZapReceipt('legacy-receipt-control', messageId, 21, null);
    await store.recordZapIngest(
      indexedZapIngest({
        id: 'legacy-ingest-control',
        receiptId: 'legacy-receipt-control',
        createdAt: '2026-09-18T10:00:00.000Z',
        bolt11: 'lnbc-legacy-control',
      }),
    );

    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'later-receipt-control',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-later-control'],
        ],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 2,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect((await store.getById(messageId))?.sats).toBe(42);
    expect(
      (await store.listZapIngests(10)).some(
        (row) => row.receiptId === 'later-receipt-control' && row.outcome === 'indexed',
      ),
    ).toBe(true);
  });

  it('backfills a legacy credit so a second receipt for its payment is settled', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'legacy-backfill-author',
      messageId: 'legacy-message',
      lightningAddress: 'legacy-backfill@example.com',
    });
    const paymentHash = '28'.repeat(32);
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await store.recordZapReceipt('legacy-receipt-backfill', messageId, 21, null);
    await store.recordZapIngest(
      indexedZapIngest({
        id: 'legacy-ingest-backfill',
        receiptId: 'legacy-receipt-backfill',
        createdAt: '2026-09-18T10:00:00.000Z',
        bolt11: 'lnbc-legacy-backfill',
      }),
    );
    await backfillZapPayments(store);

    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'later-receipt-backfill',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-later-backfill'],
        ],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 2,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect((await store.getById(messageId))?.sats).toBe(21);
    expect(
      (await store.listZapIngests(10)).some(
        (row) =>
          row.receiptId === 'later-receipt-backfill' &&
          row.outcome === 'rejected' &&
          row.reason === 'settled',
      ),
    ).toBe(true);
  });

  it('rejects a later real receipt when its payment hash was manually settled', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
      lightningAddress: 'manual@example.com',
    });
    const paymentHash = '29'.repeat(32);
    await seedManualInvoice(store, paymentHash);
    const settled = await settleInvoiceManually({
      store,
      auth,
      now: () => 1,
      paymentHash,
      note: 'wallet evidence',
    });
    expect(settled.ok).toBe(true);

    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 210_000_000 });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'real-receipt-after-manual',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-manual'],
        ],
      },
    ];
    const fetchImpl = vi.fn(failFetch());
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 2,
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await store.getById('manual-message'))?.sats).toBe(210_000);
    const ingests = await store.listZapIngests(10);
    expect(
      ingests.some(
        (row) =>
          row.receiptId === 'real-receipt-after-manual' &&
          row.outcome === 'rejected' &&
          row.reason === 'settled',
      ),
    ).toBe(true);
  });

  it('does not expose a real-receipt credit when its locked indexed ingest write fails', async () => {
    class FailingReceiptIngestStore extends InMemoryMessageStore {
      failReceiptIngest = true;

      override recordZapIngest(row: ZapIngestRow): Promise<void> {
        if (row.receiptId === 'real-receipt-ingest-failure' && this.failReceiptIngest) {
          this.failReceiptIngest = false;
          return Promise.reject(new Error('ingest persist boom'));
        }
        return super.recordZapIngest(row);
      }
    }
    const store = new FailingReceiptIngestStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'claim-failure-author',
      messageId: 'manual-message',
      lightningAddress: 'claim-failure@example.com',
    });
    const paymentHash = '2a'.repeat(32);
    await seedManualInvoice(store, paymentHash, { amountSats: 21 });
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'real-receipt-ingest-failure',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-claim-failure'],
        ],
      },
    ];
    const args = {
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 2,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest(args);
    expect((await store.getById('manual-message'))?.sats).toBe(0);
    expect(await store.listZapIngests(10)).toEqual([]);

    await ingest(args);
    warn.mockRestore();
    expect((await store.getById('manual-message'))?.sats).toBe(21);
    expect(await store.listZapIngests(10)).toEqual([
      expect.objectContaining({
        receiptId: 'real-receipt-ingest-failure',
        outcome: 'indexed',
        reason: null,
      }),
    ]);

    await expect(
      settleInvoiceManually({
        store,
        auth,
        now: () => 3,
        paymentHash,
        note: 'wallet evidence',
      }),
    ).resolves.toEqual({ ok: false, reason: 'duplicate' });
    expect((await store.getById('manual-message'))?.sats).toBe(21);
  });

  it('retries the same payment claim after the first receipt credit throws', async () => {
    class FailingReceiptCreditStore extends InMemoryMessageStore {
      recordZapReceiptCalls = 0;

      override recordZapReceipt(
        ...args: Parameters<InMemoryMessageStore['recordZapReceipt']>
      ): ReturnType<InMemoryMessageStore['recordZapReceipt']> {
        this.recordZapReceiptCalls += 1;
        if (this.recordZapReceiptCalls === 1) {
          return Promise.reject(new Error('receipt credit failed'));
        }
        return super.recordZapReceipt(...args);
      }
    }
    const store = new FailingReceiptCreditStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'credit-retry-author',
      messageId: 'credit-retry-message',
      lightningAddress: 'credit-retry@example.com',
    });
    const paymentHash = '2c'.repeat(32);
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'credit-retry-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-credit-retry'],
        ],
      },
    ];
    const args = {
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 2,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await ingest(args);
    expect((await store.getById(messageId))?.sats).toBe(0);
    expect(
      (await store.listZapIngests(10)).some(
        (row) =>
          row.receiptId === 'credit-retry-receipt' &&
          row.outcome === 'rejected' &&
          row.reason === 'error',
      ),
    ).toBe(true);

    await ingest(args);
    warn.mockRestore();
    expect(store.recordZapReceiptCalls).toBe(2);
    expect((await store.getById(messageId))?.sats).toBe(21);
    expect(
      (await store.listZapIngests(10)).some(
        (row) => row.receiptId === 'credit-retry-receipt' && row.outcome === 'indexed',
      ),
    ).toBe(true);
  });

  it('keeps the payment claim after deleting and recreating a settled message', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'restored-author',
      messageId: 'manual-message',
      lightningAddress: 'restored@example.com',
    });
    const paymentHash = '2b'.repeat(32);
    const manualReceiptId = manualReceiptIdForPaymentHash(paymentHash);
    await seedManualInvoice(store, paymentHash);
    expect(
      (
        await settleInvoiceManually({
          store,
          auth,
          now: () => 1,
          paymentHash,
          note: 'wallet evidence',
        })
      ).ok,
    ).toBe(true);
    expect(await store.deleteById('manual-message')).toBe(true);
    expect(await store.getZapReceiptGift(manualReceiptId)).toBeUndefined();
    await seedStore({
      store,
      auth,
      accountId: 'restored-author',
      messageId: 'manual-message',
      lightningAddress: 'restored@example.com',
    });

    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 210_000_000 });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'real-receipt-after-restore',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-after-restore'],
        ],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 2,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect((await store.getById('manual-message'))?.sats).toBe(0);
    expect(
      (await store.listZapIngests(10)).some(
        (row) =>
          row.receiptId === 'real-receipt-after-restore' &&
          row.outcome === 'rejected' &&
          row.reason === 'settled',
      ),
    ).toBe(true);
  });

  it('persists one rejected/duplicate for a known receipt then skips validation', async () => {
    const base = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store: base,
      auth,
      accountId: 'acc-known-dup',
      lightningAddress: 'zap-known-dup@example.com',
    });
    await base.recordZapReceipt('r-known-dup', messageId, 21, null);
    let getByEventIdCalls = 0;
    const store: MessageStore = {
      listLatest: (limit: number) => base.listLatest(limit),
      listFeed: (query: MessageFeedQuery) => base.listFeed(query),
      listDebug: (limit: number) => base.listDebug(limit),
      postCountsByUtcDay: () => base.postCountsByUtcDay(),
      listHidden: (limit: number) => base.listHidden(limit),
      listIdsByPrefix: (prefix: string) => base.listIdsByPrefix(prefix),
      listPlaces: (limit: number) => base.listPlaces(limit),
      listShopPins: (limit: number) => base.listShopPins(limit),
      listLiveAssignedShops: () => base.listLiveAssignedShops(),
      listDirectChildren: (parentId: string) => base.listDirectChildren(parentId),
      listChildIds: (parentId: string) => base.listChildIds(parentId),
      listReplies: (parentId: string, limit?: number, includeHidden?: boolean) =>
        base.listReplies(parentId, limit, includeHidden),
      listRecentReplies: (limit: number) => base.listRecentReplies(limit),
      listPublishedEventIds: (limit: number) => base.listPublishedEventIds(limit),
      create: (...args: Parameters<InMemoryMessageStore['create']>) => base.create(...args),
      findLiveByAccountContent: (
        ...args: Parameters<InMemoryMessageStore['findLiveByAccountContent']>
      ) => base.findLiveByAccountContent(...args),
      accountHasLivePost: (...args: Parameters<InMemoryMessageStore['accountHasLivePost']>) =>
        base.accountHasLivePost(...args),
      accountHasLiveTopLevelPost: (
        ...args: Parameters<InMemoryMessageStore['accountHasLiveTopLevelPost']>
      ) => base.accountHasLiveTopLevelPost(...args),
      accountHasTopLevelPost: (
        ...args: Parameters<InMemoryMessageStore['accountHasTopLevelPost']>
      ) => base.accountHasTopLevelPost(...args),
      createFirstPost: (...args: Parameters<InMemoryMessageStore['createFirstPost']>) =>
        base.createFirstPost(...args),
      accountHasLiveTopLevelMediaPost: (
        ...args: Parameters<InMemoryMessageStore['accountHasLiveTopLevelMediaPost']>
      ) => base.accountHasLiveTopLevelMediaPost(...args),
      latestLiveTopLevelMediaId: (
        ...args: Parameters<InMemoryMessageStore['latestLiveTopLevelMediaId']>
      ) => base.latestLiveTopLevelMediaId(...args),
      accountHasWelcomeGift: (...args: Parameters<InMemoryMessageStore['accountHasWelcomeGift']>) =>
        base.accountHasWelcomeGift(...args),
      countByAccount: (...args: Parameters<InMemoryMessageStore['countByAccount']>) =>
        base.countByAccount(...args),
      countByPubkey: (...args: Parameters<InMemoryMessageStore['countByPubkey']>) =>
        base.countByPubkey(...args),
      countAttributedReplies: (
        ...args: Parameters<InMemoryMessageStore['countAttributedReplies']>
      ) => base.countAttributedReplies(...args),
      listPostsByAccount: (...args: Parameters<InMemoryMessageStore['listPostsByAccount']>) =>
        base.listPostsByAccount(...args),
      listPostsByPubkey: (...args: Parameters<InMemoryMessageStore['listPostsByPubkey']>) =>
        base.listPostsByPubkey(...args),
      countShopsByAccount: (...args: Parameters<InMemoryMessageStore['countShopsByAccount']>) =>
        base.countShopsByAccount(...args),
      listShopsByAccount: (...args: Parameters<InMemoryMessageStore['listShopsByAccount']>) =>
        base.listShopsByAccount(...args),
      countShopsByPubkey: (...args: Parameters<InMemoryMessageStore['countShopsByPubkey']>) =>
        base.countShopsByPubkey(...args),
      listShopsByPubkey: (...args: Parameters<InMemoryMessageStore['listShopsByPubkey']>) =>
        base.listShopsByPubkey(...args),
      countCreditsByAccount: (...args: Parameters<InMemoryMessageStore['countCreditsByAccount']>) =>
        base.countCreditsByAccount(...args),
      listCreditsByAccount: (...args: Parameters<InMemoryMessageStore['listCreditsByAccount']>) =>
        base.listCreditsByAccount(...args),
      countCreditsByPubkey: (...args: Parameters<InMemoryMessageStore['countCreditsByPubkey']>) =>
        base.countCreditsByPubkey(...args),
      listCreditsByPubkey: (...args: Parameters<InMemoryMessageStore['listCreditsByPubkey']>) =>
        base.listCreditsByPubkey(...args),
      listRepliesByAccount: (...args: Parameters<InMemoryMessageStore['listRepliesByAccount']>) =>
        base.listRepliesByAccount(...args),
      listRepliesByPubkey: (...args: Parameters<InMemoryMessageStore['listRepliesByPubkey']>) =>
        base.listRepliesByPubkey(...args),
      getPhoto: (id: string) => base.getPhoto(id),
      getExtraPhoto: (id: string, index: number) => base.getExtraPhoto(id, index),
      listExtraPhotos: (id: string) => base.listExtraPhotos(id),
      getPhotoContentTypes: (id: string) => base.getPhotoContentTypes(id),
      getPhotoSet: (id: string) => base.getPhotoSet(id),
      deleteById: (id: string) => base.deleteById(id),
      markDeleted: (id: string, at: Date, by: string) => base.markDeleted(id, at, by),
      markUndeleted: (id: string) => base.markUndeleted(id),
      setPlace: (...args: Parameters<InMemoryMessageStore['setPlace']>) => base.setPlace(...args),
      setShopAccount: (...args: Parameters<InMemoryMessageStore['setShopAccount']>) =>
        base.setShopAccount(...args),
      appendEdit: (...args: Parameters<InMemoryMessageStore['appendEdit']>) =>
        base.appendEdit(...args),
      listEdits: (...args: Parameters<InMemoryMessageStore['listEdits']>) =>
        base.listEdits(...args),
      getById: (id: string) => base.getById(id),
      getByIds: (ids: readonly string[]) => base.getByIds(ids),
      getByEventId: async (id: string) => {
        getByEventIdCalls += 1;
        return base.getByEventId(id);
      },
      claimUnsigned: (...args: Parameters<InMemoryMessageStore['claimUnsigned']>) =>
        base.claimUnsigned(...args),
      claimUnpublished: (...args: Parameters<InMemoryMessageStore['claimUnpublished']>) =>
        base.claimUnpublished(...args),
      listPendingSigned: (limit: number) => base.listPendingSigned(limit),
      listSignedMissingPhoto: (limit: number) => base.listSignedMissingPhoto(limit),
      listSignedMissingVideo: (limit: number) => base.listSignedMissingVideo(limit),
      listSignedMissingHashtags: (limit: number) => base.listSignedMissingHashtags(limit),
      clearSignedEvent: (...args: Parameters<InMemoryMessageStore['clearSignedEvent']>) =>
        base.clearSignedEvent(...args),
      resetSignedEvent: (...args: Parameters<InMemoryMessageStore['resetSignedEvent']>) =>
        base.resetSignedEvent(...args),
      updateText: (...args: Parameters<InMemoryMessageStore['updateText']>) =>
        base.updateText(...args),
      updatePhoto: (...args: Parameters<InMemoryMessageStore['updatePhoto']>) =>
        base.updatePhoto(...args),
      updateSignedEvent: (...args: Parameters<InMemoryMessageStore['updateSignedEvent']>) =>
        base.updateSignedEvent(...args),
      updatePublishState: (...args: Parameters<InMemoryMessageStore['updatePublishState']>) =>
        base.updatePublishState(...args),
      addSats: (...args: Parameters<InMemoryMessageStore['addSats']>) => base.addSats(...args),
      addReceivedSats: (...args: Parameters<InMemoryMessageStore['addReceivedSats']>) =>
        base.addReceivedSats(...args),
      listCreditPayers: (messageId: string) => base.listCreditPayers(messageId),
      previewCreditPayerSnapshot: (
        ...args: Parameters<InMemoryMessageStore['previewCreditPayerSnapshot']>
      ) => base.previewCreditPayerSnapshot(...args),
      sumUnassignedCreditSats: (messageId: string) => base.sumUnassignedCreditSats(messageId),
      listRepayments: (messageId: string) => base.listRepayments(messageId),
      listLoanLedger: (accountId: string) => base.listLoanLedger(accountId),
      markRepaymentPaid: (row: Parameters<InMemoryMessageStore['markRepaymentPaid']>[0]) =>
        base.markRepaymentPaid(row),
      listRepaymentParts: (messageId: string) => base.listRepaymentParts(messageId),
      withAccountLocks: (accountIds, run) => base.withAccountLocks(accountIds, run),
      withMessageLock: (messageId, run) => base.withMessageLock(messageId, run),
      withRepaymentLock: (messageId, dayIndex, recipientAccountId, run) =>
        base.withRepaymentLock(messageId, dayIndex, recipientAccountId, run),
      markRepaymentPartPaid: (...args: Parameters<InMemoryMessageStore['markRepaymentPartPaid']>) =>
        base.markRepaymentPartPaid(...args),
      isClaimOnlyRepaymentInvoice: (paymentHash, identity) =>
        base.isClaimOnlyRepaymentInvoice(paymentHash, identity),
      settleRepaymentPayment: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPayment(paymentHash, receiptEventId, claimedAt, settlement),
      settleRepaymentPaymentLocked: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPaymentLocked(paymentHash, receiptEventId, claimedAt, settlement),
      closeCredit: (...args: Parameters<InMemoryMessageStore['closeCredit']>) =>
        base.closeCredit(...args),
      claimZapPayment: (...args: Parameters<InMemoryMessageStore['claimZapPayment']>) =>
        base.claimZapPayment(...args),
      zapPaymentReceiptId: (hash: string) => base.zapPaymentReceiptId(hash),
      recordZapReceipt: (...args: Parameters<InMemoryMessageStore['recordZapReceipt']>) =>
        base.recordZapReceipt(...args),
      recordInvoiceAttempt: (...args: Parameters<InMemoryMessageStore['recordInvoiceAttempt']>) =>
        base.recordInvoiceAttempt(...args),
      heartStats: (ids: readonly string[], viewer: string | null) => base.heartStats(ids, viewer),
      heartSenders: (id: string) => base.heartSenders(id),
      listInvoiceAttempts: (limit: number) => base.listInvoiceAttempts(limit),
      listInvoiceAttemptsForMessage: (messageId: string) =>
        base.listInvoiceAttemptsForMessage(messageId),
      listRecentOkInvoiceAttempts: (since: Date, limit: number) =>
        base.listRecentOkInvoiceAttempts(since, limit),
      recordZapIngest: (...args: Parameters<InMemoryMessageStore['recordZapIngest']>) =>
        base.recordZapIngest(...args),
      listZapIngests: (limit: number) => base.listZapIngests(limit),
      findOkInvoiceByPaymentHash: (hash: string) => base.findOkInvoiceByPaymentHash(hash),
      findOkInvoiceByDescription: (messageId: string, description: string) =>
        base.findOkInvoiceByDescription(messageId, description),
      findOkInvoiceByPr: (pr: string) => base.findOkInvoiceByPr(pr),
      updateZapReceiptGift: (...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>) =>
        base.updateZapReceiptGift(...args),
      getZapReceiptGift: (id: string) => base.getZapReceiptGift(id),
      listZapReceiptsAwaitingGiftReply: (limit: number) =>
        base.listZapReceiptsAwaitingGiftReply(limit),
      attributeZapReceipt: (...args: Parameters<InMemoryMessageStore['attributeZapReceipt']>) =>
        base.attributeZapReceipt(...args),
      recordZapper: (...args: Parameters<InMemoryMessageStore['recordZapper']>) =>
        base.recordZapper(...args),
      listZapperPubkeys: (...args: Parameters<InMemoryMessageStore['listZapperPubkeys']>) =>
        base.listZapperPubkeys(...args),
      listZappers: (...args: Parameters<InMemoryMessageStore['listZappers']>) =>
        base.listZappers(...args),
      blockPubkeyAndHideRows: (
        ...args: Parameters<InMemoryMessageStore['blockPubkeyAndHideRows']>
      ) => base.blockPubkeyAndHideRows(...args),
      unblockPubkeyByMessage: (
        ...args: Parameters<InMemoryMessageStore['unblockPubkeyByMessage']>
      ) => base.unblockPubkeyByMessage(...args),
      isPubkeyBlocked: (...args: Parameters<InMemoryMessageStore['isPubkeyBlocked']>) =>
        base.isPubkeyBlocked(...args),
      isZapperPubkey: (...args: Parameters<InMemoryMessageStore['isZapperPubkey']>) =>
        base.isZapperPubkey(...args),
      listBlockedPubkeys: (...args: Parameters<InMemoryMessageStore['listBlockedPubkeys']>) =>
        base.listBlockedPubkeys(...args),
      listBlockedPubkeyRows: (...args: Parameters<InMemoryMessageStore['listBlockedPubkeyRows']>) =>
        base.listBlockedPubkeyRows(...args),
      listUnattributedIndexedReceipts: (
        ...args: Parameters<InMemoryMessageStore['listUnattributedIndexedReceipts']>
      ) => base.listUnattributedIndexedReceipts(...args),
      listInvoiceAttemptsForPayer: (payerAccountId: string) =>
        base.listInvoiceAttemptsForPayer(payerAccountId),
      listIndexedZapIngests: () => base.listIndexedZapIngests(),
      listAuthoredMessages: (accountId: string) => base.listAuthoredMessages(accountId),
      listFundedCredits: () => base.listFundedCredits(),
      listOpenConversationZapEventIds: () => base.listOpenConversationZapEventIds(),
      replacePhotos: (...args: Parameters<InMemoryMessageStore['replacePhotos']>) =>
        base.replacePhotos(...args),
    };
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-known-dup',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-known-dup'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listZapIngests(10)).toHaveLength(1);
    expect((await store.listZapIngests(10))[0]?.outcome).toBe('rejected');
    expect((await store.listZapIngests(10))[0]?.reason).toBe('duplicate');
    const callsAfterFirst = getByEventIdCalls;
    expect(callsAfterFirst).toBeGreaterThan(0);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listZapIngests(10)).toHaveLength(1);
    expect(getByEventIdCalls).toBe(callsAfterFirst);
  });

  it('persists again when a non-terminal decision later becomes indexed', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const accountId = 'acc-decision-change';
    await auth.createAccount({
      id: accountId,
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'decision',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor(accountId),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await seedStore({ store, auth, accountId, createAccount: false });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-decision-change',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-decision-change'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const afterAddress = await store.listZapIngests(10);
    expect(afterAddress).toHaveLength(1);
    expect(afterAddress[0]?.outcome).toBe('rejected');
    expect(afterAddress[0]?.reason).toBe('address');
    await verifyWallet(auth, accountId, 'decision');
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const afterIndexed = await store.listZapIngests(10);
    expect(afterIndexed).toHaveLength(2);
    expect(afterIndexed.some((row) => row.outcome === 'rejected' && row.reason === 'address')).toBe(
      true,
    );
    expect(afterIndexed.some((row) => row.outcome === 'indexed' && row.reason === null)).toBe(true);
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(21);
  });

  it('does not remember a decision when recordZapIngest throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const base = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      await seedStore({
        store: base,
        auth,
        accountId: 'acc-remember-fail',
        lightningAddress: 'zap-remember-fail@example.com',
      });
      let ingestCalls = 0;
      const store: MessageStore = {
        listLatest: (limit: number) => base.listLatest(limit),
        listFeed: (query: MessageFeedQuery) => base.listFeed(query),
        listDebug: (limit: number) => base.listDebug(limit),
        postCountsByUtcDay: () => base.postCountsByUtcDay(),
        listHidden: (limit: number) => base.listHidden(limit),
        listIdsByPrefix: (prefix: string) => base.listIdsByPrefix(prefix),
        listPlaces: (limit: number) => base.listPlaces(limit),
        listShopPins: (limit: number) => base.listShopPins(limit),
        listLiveAssignedShops: () => base.listLiveAssignedShops(),
        listDirectChildren: (parentId: string) => base.listDirectChildren(parentId),
        listChildIds: (parentId: string) => base.listChildIds(parentId),
        listReplies: (parentId: string, limit?: number, includeHidden?: boolean) =>
          base.listReplies(parentId, limit, includeHidden),
        listRecentReplies: (limit: number) => base.listRecentReplies(limit),
        listPublishedEventIds: (limit: number) => base.listPublishedEventIds(limit),
        create: (...args: Parameters<InMemoryMessageStore['create']>) => base.create(...args),
        findLiveByAccountContent: (
          ...args: Parameters<InMemoryMessageStore['findLiveByAccountContent']>
        ) => base.findLiveByAccountContent(...args),
        accountHasLivePost: (...args: Parameters<InMemoryMessageStore['accountHasLivePost']>) =>
          base.accountHasLivePost(...args),
        accountHasLiveTopLevelPost: (
          ...args: Parameters<InMemoryMessageStore['accountHasLiveTopLevelPost']>
        ) => base.accountHasLiveTopLevelPost(...args),
        accountHasTopLevelPost: (
          ...args: Parameters<InMemoryMessageStore['accountHasTopLevelPost']>
        ) => base.accountHasTopLevelPost(...args),
        createFirstPost: (...args: Parameters<InMemoryMessageStore['createFirstPost']>) =>
          base.createFirstPost(...args),
        accountHasLiveTopLevelMediaPost: (
          ...args: Parameters<InMemoryMessageStore['accountHasLiveTopLevelMediaPost']>
        ) => base.accountHasLiveTopLevelMediaPost(...args),
        latestLiveTopLevelMediaId: (
          ...args: Parameters<InMemoryMessageStore['latestLiveTopLevelMediaId']>
        ) => base.latestLiveTopLevelMediaId(...args),
        accountHasWelcomeGift: (
          ...args: Parameters<InMemoryMessageStore['accountHasWelcomeGift']>
        ) => base.accountHasWelcomeGift(...args),
        countByAccount: (...args: Parameters<InMemoryMessageStore['countByAccount']>) =>
          base.countByAccount(...args),
        countByPubkey: (...args: Parameters<InMemoryMessageStore['countByPubkey']>) =>
          base.countByPubkey(...args),
        countAttributedReplies: (
          ...args: Parameters<InMemoryMessageStore['countAttributedReplies']>
        ) => base.countAttributedReplies(...args),
        listPostsByAccount: (...args: Parameters<InMemoryMessageStore['listPostsByAccount']>) =>
          base.listPostsByAccount(...args),
        listPostsByPubkey: (...args: Parameters<InMemoryMessageStore['listPostsByPubkey']>) =>
          base.listPostsByPubkey(...args),
        countShopsByAccount: (...args: Parameters<InMemoryMessageStore['countShopsByAccount']>) =>
          base.countShopsByAccount(...args),
        listShopsByAccount: (...args: Parameters<InMemoryMessageStore['listShopsByAccount']>) =>
          base.listShopsByAccount(...args),
        countShopsByPubkey: (...args: Parameters<InMemoryMessageStore['countShopsByPubkey']>) =>
          base.countShopsByPubkey(...args),
        listShopsByPubkey: (...args: Parameters<InMemoryMessageStore['listShopsByPubkey']>) =>
          base.listShopsByPubkey(...args),
        countCreditsByAccount: (
          ...args: Parameters<InMemoryMessageStore['countCreditsByAccount']>
        ) => base.countCreditsByAccount(...args),
        listCreditsByAccount: (...args: Parameters<InMemoryMessageStore['listCreditsByAccount']>) =>
          base.listCreditsByAccount(...args),
        countCreditsByPubkey: (...args: Parameters<InMemoryMessageStore['countCreditsByPubkey']>) =>
          base.countCreditsByPubkey(...args),
        listCreditsByPubkey: (...args: Parameters<InMemoryMessageStore['listCreditsByPubkey']>) =>
          base.listCreditsByPubkey(...args),
        listRepliesByAccount: (...args: Parameters<InMemoryMessageStore['listRepliesByAccount']>) =>
          base.listRepliesByAccount(...args),
        listRepliesByPubkey: (...args: Parameters<InMemoryMessageStore['listRepliesByPubkey']>) =>
          base.listRepliesByPubkey(...args),
        getPhoto: (id: string) => base.getPhoto(id),
        getExtraPhoto: (id: string, index: number) => base.getExtraPhoto(id, index),
        listExtraPhotos: (id: string) => base.listExtraPhotos(id),
        getPhotoContentTypes: (id: string) => base.getPhotoContentTypes(id),
        getPhotoSet: (id: string) => base.getPhotoSet(id),
        deleteById: (id: string) => base.deleteById(id),
        markDeleted: (id: string, at: Date, by: string) => base.markDeleted(id, at, by),
        markUndeleted: (id: string) => base.markUndeleted(id),
        setPlace: (...args: Parameters<InMemoryMessageStore['setPlace']>) => base.setPlace(...args),
        setShopAccount: (...args: Parameters<InMemoryMessageStore['setShopAccount']>) =>
          base.setShopAccount(...args),
        appendEdit: (...args: Parameters<InMemoryMessageStore['appendEdit']>) =>
          base.appendEdit(...args),
        listEdits: (...args: Parameters<InMemoryMessageStore['listEdits']>) =>
          base.listEdits(...args),
        getById: (id: string) => base.getById(id),
        getByIds: (ids: readonly string[]) => base.getByIds(ids),
        getByEventId: (id: string) => base.getByEventId(id),
        claimUnsigned: (...args: Parameters<InMemoryMessageStore['claimUnsigned']>) =>
          base.claimUnsigned(...args),
        claimUnpublished: (...args: Parameters<InMemoryMessageStore['claimUnpublished']>) =>
          base.claimUnpublished(...args),
        listPendingSigned: (limit: number) => base.listPendingSigned(limit),
        listSignedMissingPhoto: (limit: number) => base.listSignedMissingPhoto(limit),
        listSignedMissingVideo: (limit: number) => base.listSignedMissingVideo(limit),
        listSignedMissingHashtags: (limit: number) => base.listSignedMissingHashtags(limit),
        clearSignedEvent: (...args: Parameters<InMemoryMessageStore['clearSignedEvent']>) =>
          base.clearSignedEvent(...args),
        resetSignedEvent: (...args: Parameters<InMemoryMessageStore['resetSignedEvent']>) =>
          base.resetSignedEvent(...args),
        updateText: (...args: Parameters<InMemoryMessageStore['updateText']>) =>
          base.updateText(...args),
        updatePhoto: (...args: Parameters<InMemoryMessageStore['updatePhoto']>) =>
          base.updatePhoto(...args),
        updateSignedEvent: (...args: Parameters<InMemoryMessageStore['updateSignedEvent']>) =>
          base.updateSignedEvent(...args),
        updatePublishState: (...args: Parameters<InMemoryMessageStore['updatePublishState']>) =>
          base.updatePublishState(...args),
        addSats: (...args: Parameters<InMemoryMessageStore['addSats']>) => base.addSats(...args),
        addReceivedSats: (...args: Parameters<InMemoryMessageStore['addReceivedSats']>) =>
          base.addReceivedSats(...args),
        listCreditPayers: (messageId: string) => base.listCreditPayers(messageId),
        previewCreditPayerSnapshot: (
          ...args: Parameters<InMemoryMessageStore['previewCreditPayerSnapshot']>
        ) => base.previewCreditPayerSnapshot(...args),
        sumUnassignedCreditSats: (messageId: string) => base.sumUnassignedCreditSats(messageId),
        listRepayments: (messageId: string) => base.listRepayments(messageId),
        listLoanLedger: (accountId: string) => base.listLoanLedger(accountId),
        markRepaymentPaid: (row: Parameters<InMemoryMessageStore['markRepaymentPaid']>[0]) =>
          base.markRepaymentPaid(row),
        listRepaymentParts: (messageId: string) => base.listRepaymentParts(messageId),
        withAccountLocks: (accountIds, run) => base.withAccountLocks(accountIds, () => run(store)),
        withMessageLock: (messageId, run) => base.withMessageLock(messageId, () => run(store)),
        withRepaymentLock: (messageId, dayIndex, recipientAccountId, run) =>
          base.withRepaymentLock(messageId, dayIndex, recipientAccountId, run),
        markRepaymentPartPaid: (
          ...args: Parameters<InMemoryMessageStore['markRepaymentPartPaid']>
        ) => base.markRepaymentPartPaid(...args),
        isClaimOnlyRepaymentInvoice: (paymentHash, identity) =>
          base.isClaimOnlyRepaymentInvoice(paymentHash, identity),
        settleRepaymentPayment: (paymentHash, receiptEventId, claimedAt, settlement) =>
          base.settleRepaymentPayment(paymentHash, receiptEventId, claimedAt, settlement),
        settleRepaymentPaymentLocked: (paymentHash, receiptEventId, claimedAt, settlement) =>
          base.settleRepaymentPaymentLocked(paymentHash, receiptEventId, claimedAt, settlement),
        closeCredit: (...args: Parameters<InMemoryMessageStore['closeCredit']>) =>
          base.closeCredit(...args),
        claimZapPayment: (...args: Parameters<InMemoryMessageStore['claimZapPayment']>) =>
          base.claimZapPayment(...args),
        zapPaymentReceiptId: (hash: string) => base.zapPaymentReceiptId(hash),
        recordZapReceipt: (...args: Parameters<InMemoryMessageStore['recordZapReceipt']>) =>
          base.recordZapReceipt(...args),
        recordInvoiceAttempt: (...args: Parameters<InMemoryMessageStore['recordInvoiceAttempt']>) =>
          base.recordInvoiceAttempt(...args),
        heartStats: (ids: readonly string[], viewer: string | null) => base.heartStats(ids, viewer),
        heartSenders: (id: string) => base.heartSenders(id),
        listInvoiceAttempts: (limit: number) => base.listInvoiceAttempts(limit),
        listInvoiceAttemptsForMessage: (messageId: string) =>
          base.listInvoiceAttemptsForMessage(messageId),
        listRecentOkInvoiceAttempts: (since: Date, limit: number) =>
          base.listRecentOkInvoiceAttempts(since, limit),
        recordZapIngest: async (...args: Parameters<InMemoryMessageStore['recordZapIngest']>) => {
          ingestCalls += 1;
          if (ingestCalls === 1) {
            throw new Error('ingest persist boom');
          }
          return base.recordZapIngest(...args);
        },
        listZapIngests: (limit: number) => base.listZapIngests(limit),
        findOkInvoiceByPaymentHash: (hash: string) => base.findOkInvoiceByPaymentHash(hash),
        findOkInvoiceByDescription: (messageId: string, description: string) =>
          base.findOkInvoiceByDescription(messageId, description),
        findOkInvoiceByPr: (pr: string) => base.findOkInvoiceByPr(pr),
        updateZapReceiptGift: (...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>) =>
          base.updateZapReceiptGift(...args),
        getZapReceiptGift: (id: string) => base.getZapReceiptGift(id),
        listZapReceiptsAwaitingGiftReply: (limit: number) =>
          base.listZapReceiptsAwaitingGiftReply(limit),
        attributeZapReceipt: (...args: Parameters<InMemoryMessageStore['attributeZapReceipt']>) =>
          base.attributeZapReceipt(...args),
        recordZapper: (...args: Parameters<InMemoryMessageStore['recordZapper']>) =>
          base.recordZapper(...args),
        listZapperPubkeys: (...args: Parameters<InMemoryMessageStore['listZapperPubkeys']>) =>
          base.listZapperPubkeys(...args),
        listZappers: (...args: Parameters<InMemoryMessageStore['listZappers']>) =>
          base.listZappers(...args),
        blockPubkeyAndHideRows: (
          ...args: Parameters<InMemoryMessageStore['blockPubkeyAndHideRows']>
        ) => base.blockPubkeyAndHideRows(...args),
        unblockPubkeyByMessage: (
          ...args: Parameters<InMemoryMessageStore['unblockPubkeyByMessage']>
        ) => base.unblockPubkeyByMessage(...args),
        isPubkeyBlocked: (...args: Parameters<InMemoryMessageStore['isPubkeyBlocked']>) =>
          base.isPubkeyBlocked(...args),
        isZapperPubkey: (...args: Parameters<InMemoryMessageStore['isZapperPubkey']>) =>
          base.isZapperPubkey(...args),
        listBlockedPubkeys: (...args: Parameters<InMemoryMessageStore['listBlockedPubkeys']>) =>
          base.listBlockedPubkeys(...args),
        listBlockedPubkeyRows: (
          ...args: Parameters<InMemoryMessageStore['listBlockedPubkeyRows']>
        ) => base.listBlockedPubkeyRows(...args),
        listUnattributedIndexedReceipts: (
          ...args: Parameters<InMemoryMessageStore['listUnattributedIndexedReceipts']>
        ) => base.listUnattributedIndexedReceipts(...args),
        listInvoiceAttemptsForPayer: (payerAccountId: string) =>
          base.listInvoiceAttemptsForPayer(payerAccountId),
        listIndexedZapIngests: () => base.listIndexedZapIngests(),
        listAuthoredMessages: (accountId: string) => base.listAuthoredMessages(accountId),
        listFundedCredits: () => base.listFundedCredits(),
        listOpenConversationZapEventIds: () => base.listOpenConversationZapEventIds(),
        replacePhotos: (...args: Parameters<InMemoryMessageStore['replacePhotos']>) =>
          base.replacePhotos(...args),
      };
      const querier = new RecordingQuerier();
      querier.events = [
        {
          id: 'r-remember-fail',
          pubkey: PROVIDER_PUBKEY,
          kind: 9735,
          tags: [
            ['e', NOTE_EVENT_ID],
            ['bolt11', 'lnbc-remember-fail'],
          ],
        },
      ];
      mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => 1,
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      });
      expect(ingestCalls).toBe(1);
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => 1,
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      });
      expect(ingestCalls).toBe(2);
      const ingests = await store.listZapIngests(10);
      expect(ingests).toHaveLength(1);
      expect(ingests[0]?.outcome).toBe('indexed');
      expect(ingests[0]?.reason).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('skips a second identical non-terminal ingest write', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-same-reject',
      lightningAddress: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-same-reject',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-same-reject'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listZapIngests(10)).toHaveLength(1);
    expect((await store.listZapIngests(10))[0]?.reason).toBe('address');
  });

  it('resolves the wallet-host provider pubkey on every receipt, without the cache', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    const address = 'zap-cache-unique@example.com';
    await seedStore({
      store,
      auth,
      accountId: 'acc-cache',
      lightningAddress: address,
    });
    let fetchCount = 0;
    const spotUrl = 'https://api.coinbase.com/v2/prices/BTC-USD/spot';
    const countingFetch: FetchFn = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url !== spotUrl) {
        fetchCount += 1;
      }
      return new Response(
        JSON.stringify({
          callback: 'https://example.com/lnurlp/callback',
          minSendable: 1000,
          maxSendable: 10_000_000,
          allowsNostr: true,
          nostrPubkey: PROVIDER_PUBKEY,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    // One payment hash per invoice: the payment claim dedupes receipts that share a hash.
    mockedDecode.mockImplementation((pr) => ({
      paymentHash: createHash('sha256').update(pr).digest('hex'),
      amountMsat: 1000,
    }));
    const t0 = 1_000_000;
    for (const [receiptId, nowMs] of [
      ['r-cache-1', t0],
      ['r-cache-2', t0 + 1],
    ] as const) {
      querier.events = [
        {
          id: receiptId,
          pubkey: PROVIDER_PUBKEY,
          kind: 9735,
          tags: [
            ['e', NOTE_EVENT_ID],
            ['bolt11', `lnbc-cache-${receiptId}`],
          ],
        },
      ];
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => nowMs,
        fetchImpl: countingFetch,
      });
    }
    // Every member receives on the LNURL server host, whose keys are not cached.
    expect(fetchCount).toBe(2);

    querier.events = [
      {
        id: 'r-cache-3',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-cache-3'],
        ],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => t0 + LN_ADDRESS_CACHE_TTL_MS + 1,
      fetchImpl: countingFetch,
    });
    expect(fetchCount).toBe(3);
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(3);
  });

  it('does not increment sats when the signature check fails', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({ store, auth, accountId: 'acc-sig' });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-sig',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-sig'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      verifyReceipt: () => false,
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('rejected');
    expect(ingests[0]?.reason).toBe('sig');
    expect(ingests[0]?.receiptId).toBe('r-sig');
  });

  it('rejects a foreign-provider receipt before claiming the payment hash', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({ store, auth, accountId: 'acc-foreign' });
    const querier = new RecordingQuerier();
    const paymentHash = '12'.repeat(32);
    querier.events = [
      {
        id: 'r-foreign',
        pubkey: 'bb'.repeat(32),
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-foreign'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('rejected');
    expect(ingests[0]?.reason).toBe('pubkey');
    // The hash stays unclaimed, so the provider's real receipt can still take it.
    expect(await store.claimZapPayment(paymentHash, 'r-real', new Date(2))).toBe(true);
  });

  it('records a repayment part to the giver without increasing the ask', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-repay' });
    const giver = '11111111-1111-4111-8111-111111111111';
    await auth.createAccount({
      id: giver,
      linkingKey: null,
      role: 'basis',
      name: 'Bea',
      username: 'giver',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor(giver),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await verifyWallet(auth, giver, 'giver');
    const paymentHash = '13'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-repay',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-repay',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'giver@example.test',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-repay',
      paymentHash,
      description: repaymentPartDescription(0, giver, 3, 21n, 30n),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-repay',
        pubkey: 'bb'.repeat(32),
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-repay'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 5,
      fetchImpl: async (input, init) =>
        lnurlFetch(String(input).includes('/lnurlp/giver') ? 'bb'.repeat(32) : PROVIDER_PUBKEY)(
          input,
          init,
        ),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect(await store.listRepaymentParts(messageId)).toEqual([
      {
        kind: 'part',
        messageId,
        dayIndex: 0,
        recipientAccountId: giver,
        partIndex: 3,
        units: 21n,
        sats: 21,
        shareUnits: 30n,
        paidAt: new Date(5),
      },
    ]);
    querier.events = [
      {
        id: 'r-repay-again',
        pubkey: 'bb'.repeat(32),
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-repay'],
        ],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 6,
      fetchImpl: async (input, init) =>
        lnurlFetch(String(input).includes('/lnurlp/giver') ? 'bb'.repeat(32) : PROVIDER_PUBKEY)(
          input,
          init,
        ),
    });
    const ingests = await store.listZapIngests(10);
    expect(ingests.some((row) => row.reason === 'settled')).toBe(true);
  });

  it('records a repayment when the giver uses the same provider as the author', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-same' });
    const giver = '22222222-2222-4222-8222-222222222222';
    await auth.createAccount({
      id: giver,
      linkingKey: null,
      role: 'basis',
      name: 'Bea',
      username: 'same',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor(giver),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await verifyWallet(auth, giver, 'same');
    const paymentHash = '14'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-same',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-same',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'same@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-same',
      paymentHash,
      description: repaymentDescription(0, giver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-same',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-same'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 7,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    expect((await store.listRepayments(messageId))[0]?.recipientAccountId).toBe(giver);
  });

  it('does not claim a repayment receipt signed by someone other than the giver', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-foreign-repay' });
    const giver = '33333333-3333-4333-8333-333333333333';
    await auth.createAccount({
      id: giver,
      linkingKey: null,
      role: 'basis',
      name: 'Bea',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor(giver),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    const paymentHash = '15'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-foreign',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-foreign-repay',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'foreign@example.net',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-foreign-repay',
      paymentHash,
      description: repaymentDescription(0, giver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-foreign-repay',
        pubkey: 'cc'.repeat(32),
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-foreign-repay'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 8,
      fetchImpl: async (input, init) =>
        lnurlFetch(String(input).includes('/lnurlp/giver') ? 'bb'.repeat(32) : PROVIDER_PUBKEY)(
          input,
          init,
        ),
    });
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect(await store.claimZapPayment(paymentHash, 'r-later', new Date(9))).toBe(true);
  });

  it('rejects a repayment receipt for another note and does not credit the ask', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'acc-repay-event',
      lightningAddress: 'repay-event@example.com',
    });
    const otherId = await seedStore({
      store,
      auth,
      accountId: 'acc-repay-other-note',
      eventId: 'dd'.repeat(32),
      lightningAddress: 'repay-other@example.com',
    });
    const giver = '55555555-5555-4555-8555-555555555555';
    const paymentHash = '17'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-repay-event',
      createdAt: new Date(1),
      messageId: otherId,
      payerAccountId: 'acc-repay-event',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'repay-event@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-repay-event',
      paymentHash,
      description: repaymentDescription(0, giver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-repay-event',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-repay-event'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 12,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect((await store.listZapIngests(10))[0]?.outcome).toBe('rejected');
    expect((await store.listZapIngests(10))[0]?.reason).toBe('event');
    expect(await store.claimZapPayment(paymentHash, 'r-after-event', new Date(13))).toBe(true);
  });

  it('rejects a repayment receipt whose sat amount differs and does not credit the ask', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'acc-repay-amount',
      lightningAddress: 'repay-amount@example.com',
    });
    const giver = '66666666-6666-4666-8666-666666666666';
    const paymentHash = '18'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-repay-amount',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-repay-amount',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'repay-amount@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-repay-amount',
      paymentHash,
      description: repaymentDescription(0, giver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-repay-amount',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-repay-amount'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 42_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 14,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect((await store.listZapIngests(10))[0]?.outcome).toBe('rejected');
    expect((await store.listZapIngests(10))[0]?.reason).toBe('amount');
    expect(await store.claimZapPayment(paymentHash, 'r-after-amount', new Date(15))).toBe(true);
  });

  it('rejects a repayment whose giver has no account and does not claim the hash', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-nogiver' });
    const giver = '44444444-4444-4444-8444-444444444444';
    const paymentHash = '16'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-nogiver',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-nogiver',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'gone@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-nogiver',
      paymentHash,
      description: repaymentDescription(0, giver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-nogiver',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-nogiver'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 10,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
    expect(await store.claimZapPayment(paymentHash, 'r-after-missing', new Date(11))).toBe(true);
  });

  it('repairs a claim-only repayment onto the survivor without looking up the merged-away giver', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-repay-repair' });
    const mergedAway = '77777777-7777-4777-8777-777777777777';
    const survivor = '88888888-8888-4888-8888-888888888888';
    const paymentHash = '19'.repeat(32);
    const receiptId = 'r-repay-repair';
    await store.recordInvoiceAttempt({
      id: 'inv-repay-repair',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-repay-repair',
      authorAccountId: survivor,
      amountSats: 21,
      lightningAddress: 'gone@example.test',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-repay-repair',
      paymentHash,
      description: repaymentDescription(0, mergedAway),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    // The claim committed, the settlement insert failed, and a historical
    // merge moved the invoice recipient while its description stayed frozen.
    expect(await store.claimZapPayment(paymentHash, receiptId, new Date(1))).toBe(true);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: receiptId,
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-repay-repair'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    const fetchImpl = vi.fn<typeof fetch>();

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 12,
      fetchImpl,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await store.listRepayments(messageId)).toEqual([
      {
        dayIndex: 0,
        recipientAccountId: survivor,
        dueSats: 21,
        paidAt: new Date(12),
      },
    ]);
    expect(await store.listIndexedZapIngests()).toEqual([
      expect.objectContaining({ receiptId, outcome: 'indexed', reason: null }),
    ]);
  });

  it('receipt settlement keeps part index 3 and uses the survivor read under lock', async () => {
    const mergedSource = '77777777-7777-4777-8777-777777777777';
    const mergeSurvivor = '88888888-8888-4888-8888-888888888888';
    class MergedPartInvoiceStore extends InMemoryMessageStore {
      lookups = 0;

      override async findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPaymentHash(...args);
        this.lookups += 1;
        return found === undefined
          ? undefined
          : {
              ...found,
              authorAccountId: this.lookups === 1 ? mergedSource : mergeSurvivor,
            };
      }
    }
    const store = new MergedPartInvoiceStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-part-repair' });
    const paymentHash = '1a'.repeat(32);
    const receiptId = 'r-part-repair';
    await store.recordInvoiceAttempt({
      id: 'inv-part-repair',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-part-repair',
      authorAccountId: mergedSource,
      amountSats: 21,
      lightningAddress: 'gone@example.test',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-part-repair',
      paymentHash,
      description: repaymentPartDescription(0, mergedSource, 3, 21n, 21n),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    expect(await store.claimZapPayment(paymentHash, receiptId, new Date(1))).toBe(true);
    const settleRepayment = vi.spyOn(store, 'settleRepaymentPaymentLocked');
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: receiptId,
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-part-repair'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 13,
      fetchImpl: vi.fn<typeof fetch>(),
    });

    expect(store.lookups).toBe(3);
    expect(settleRepayment).toHaveBeenCalledTimes(1);
    expect(settleRepayment).toHaveBeenCalledWith(
      paymentHash,
      receiptId,
      new Date(13),
      {
        kind: 'part',
        messageId,
        dayIndex: 0,
        recipientAccountId: mergeSurvivor,
        partIndex: 3,
        units: 21n,
        sats: 21,
        shareUnits: 21n,
        paidAt: new Date(13),
      },
      true,
    );
    expect(await store.listRepaymentParts(messageId)).toEqual([
      expect.objectContaining({
        recipientAccountId: mergeSurvivor,
        partIndex: 3,
        units: 21n,
        sats: 21,
      }),
    ]);
    expect(await store.listIndexedZapIngests()).toEqual([
      expect.objectContaining({ receiptId, outcome: 'indexed', reason: null }),
    ]);
  });

  it('rejects a repayment receipt when the invoice disappears before the message lock', async () => {
    const vanishingGiver = '99999999-9999-4999-8999-999999999999';
    class VanishingRepaymentInvoiceStore extends InMemoryMessageStore {
      lookups = 0;

      override async findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPaymentHash(...args);
        this.lookups += 1;
        return this.lookups < 3 ? found : undefined;
      }
    }
    const store = new VanishingRepaymentInvoiceStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-vanishing-repayment' });
    const paymentHash = '1b'.repeat(32);
    const receiptId = 'r-vanishing-repayment';
    await store.recordInvoiceAttempt({
      id: 'inv-vanishing-repayment',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-vanishing-repayment',
      authorAccountId: vanishingGiver,
      amountSats: 21,
      lightningAddress: 'gone@example.test',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-vanishing-repayment',
      paymentHash,
      description: repaymentDescription(0, vanishingGiver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: receiptId,
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-vanishing-repayment'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 14,
      fetchImpl: vi.fn<typeof fetch>(),
    });

    expect(store.lookups).toBe(3);
    expect(await store.listZapIngests(10)).toEqual([
      expect.objectContaining({ receiptId, outcome: 'rejected', reason: 'settled' }),
    ]);
    expect(await store.zapPaymentReceiptId(paymentHash)).toBeUndefined();
    expect(await store.listZapReceipts(10)).toEqual([]);
    expect(await store.listRepayments(messageId)).toEqual([]);
  });

  it('logs nostr.zap.ingest.record_failed when recordZapIngest throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const base = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      await seedStore({
        store: base,
        auth,
        accountId: 'acc-record-fail',
        lightningAddress: 'zap-record-fail@example.com',
      });
      const unrelatedHash = '22'.repeat(32);
      await base.claimZapPayment(unrelatedHash, 'unrelated-receipt', new Date(0));
      const store: MessageStore = {
        listLatest: (limit: number) => base.listLatest(limit),
        listFeed: (query: MessageFeedQuery) => base.listFeed(query),
        listDebug: (limit: number) => base.listDebug(limit),
        postCountsByUtcDay: () => base.postCountsByUtcDay(),
        listHidden: (limit: number) => base.listHidden(limit),
        listIdsByPrefix: (prefix: string) => base.listIdsByPrefix(prefix),
        listPlaces: (limit: number) => base.listPlaces(limit),
        listShopPins: (limit: number) => base.listShopPins(limit),
        listLiveAssignedShops: () => base.listLiveAssignedShops(),
        listDirectChildren: (parentId: string) => base.listDirectChildren(parentId),
        listChildIds: (parentId: string) => base.listChildIds(parentId),
        listReplies: (parentId: string, limit?: number, includeHidden?: boolean) =>
          base.listReplies(parentId, limit, includeHidden),
        listRecentReplies: (limit: number) => base.listRecentReplies(limit),
        listPublishedEventIds: (limit: number) => base.listPublishedEventIds(limit),
        create: (...args: Parameters<InMemoryMessageStore['create']>) => base.create(...args),
        findLiveByAccountContent: (
          ...args: Parameters<InMemoryMessageStore['findLiveByAccountContent']>
        ) => base.findLiveByAccountContent(...args),
        accountHasLivePost: (...args: Parameters<InMemoryMessageStore['accountHasLivePost']>) =>
          base.accountHasLivePost(...args),
        accountHasLiveTopLevelPost: (
          ...args: Parameters<InMemoryMessageStore['accountHasLiveTopLevelPost']>
        ) => base.accountHasLiveTopLevelPost(...args),
        accountHasTopLevelPost: (
          ...args: Parameters<InMemoryMessageStore['accountHasTopLevelPost']>
        ) => base.accountHasTopLevelPost(...args),
        createFirstPost: (...args: Parameters<InMemoryMessageStore['createFirstPost']>) =>
          base.createFirstPost(...args),
        accountHasLiveTopLevelMediaPost: (
          ...args: Parameters<InMemoryMessageStore['accountHasLiveTopLevelMediaPost']>
        ) => base.accountHasLiveTopLevelMediaPost(...args),
        latestLiveTopLevelMediaId: (
          ...args: Parameters<InMemoryMessageStore['latestLiveTopLevelMediaId']>
        ) => base.latestLiveTopLevelMediaId(...args),
        accountHasWelcomeGift: (
          ...args: Parameters<InMemoryMessageStore['accountHasWelcomeGift']>
        ) => base.accountHasWelcomeGift(...args),
        countByAccount: (...args: Parameters<InMemoryMessageStore['countByAccount']>) =>
          base.countByAccount(...args),
        countByPubkey: (...args: Parameters<InMemoryMessageStore['countByPubkey']>) =>
          base.countByPubkey(...args),
        countAttributedReplies: (
          ...args: Parameters<InMemoryMessageStore['countAttributedReplies']>
        ) => base.countAttributedReplies(...args),
        listPostsByAccount: (...args: Parameters<InMemoryMessageStore['listPostsByAccount']>) =>
          base.listPostsByAccount(...args),
        listPostsByPubkey: (...args: Parameters<InMemoryMessageStore['listPostsByPubkey']>) =>
          base.listPostsByPubkey(...args),
        countShopsByAccount: (...args: Parameters<InMemoryMessageStore['countShopsByAccount']>) =>
          base.countShopsByAccount(...args),
        listShopsByAccount: (...args: Parameters<InMemoryMessageStore['listShopsByAccount']>) =>
          base.listShopsByAccount(...args),
        countShopsByPubkey: (...args: Parameters<InMemoryMessageStore['countShopsByPubkey']>) =>
          base.countShopsByPubkey(...args),
        listShopsByPubkey: (...args: Parameters<InMemoryMessageStore['listShopsByPubkey']>) =>
          base.listShopsByPubkey(...args),
        countCreditsByAccount: (
          ...args: Parameters<InMemoryMessageStore['countCreditsByAccount']>
        ) => base.countCreditsByAccount(...args),
        listCreditsByAccount: (...args: Parameters<InMemoryMessageStore['listCreditsByAccount']>) =>
          base.listCreditsByAccount(...args),
        countCreditsByPubkey: (...args: Parameters<InMemoryMessageStore['countCreditsByPubkey']>) =>
          base.countCreditsByPubkey(...args),
        listCreditsByPubkey: (...args: Parameters<InMemoryMessageStore['listCreditsByPubkey']>) =>
          base.listCreditsByPubkey(...args),
        listRepliesByAccount: (...args: Parameters<InMemoryMessageStore['listRepliesByAccount']>) =>
          base.listRepliesByAccount(...args),
        listRepliesByPubkey: (...args: Parameters<InMemoryMessageStore['listRepliesByPubkey']>) =>
          base.listRepliesByPubkey(...args),
        getPhoto: (id: string) => base.getPhoto(id),
        getExtraPhoto: (id: string, index: number) => base.getExtraPhoto(id, index),
        listExtraPhotos: (id: string) => base.listExtraPhotos(id),
        getPhotoContentTypes: (id: string) => base.getPhotoContentTypes(id),
        getPhotoSet: (id: string) => base.getPhotoSet(id),
        deleteById: (id: string) => base.deleteById(id),
        markDeleted: (id: string, at: Date, by: string) => base.markDeleted(id, at, by),
        markUndeleted: (id: string) => base.markUndeleted(id),
        setPlace: (...args: Parameters<InMemoryMessageStore['setPlace']>) => base.setPlace(...args),
        setShopAccount: (...args: Parameters<InMemoryMessageStore['setShopAccount']>) =>
          base.setShopAccount(...args),
        appendEdit: (...args: Parameters<InMemoryMessageStore['appendEdit']>) =>
          base.appendEdit(...args),
        listEdits: (...args: Parameters<InMemoryMessageStore['listEdits']>) =>
          base.listEdits(...args),
        getById: (id: string) => base.getById(id),
        getByIds: (ids: readonly string[]) => base.getByIds(ids),
        getByEventId: (id: string) => base.getByEventId(id),
        claimUnsigned: (...args: Parameters<InMemoryMessageStore['claimUnsigned']>) =>
          base.claimUnsigned(...args),
        claimUnpublished: (...args: Parameters<InMemoryMessageStore['claimUnpublished']>) =>
          base.claimUnpublished(...args),
        listPendingSigned: (limit: number) => base.listPendingSigned(limit),
        listSignedMissingPhoto: (limit: number) => base.listSignedMissingPhoto(limit),
        listSignedMissingVideo: (limit: number) => base.listSignedMissingVideo(limit),
        listSignedMissingHashtags: (limit: number) => base.listSignedMissingHashtags(limit),
        clearSignedEvent: (...args: Parameters<InMemoryMessageStore['clearSignedEvent']>) =>
          base.clearSignedEvent(...args),
        resetSignedEvent: (...args: Parameters<InMemoryMessageStore['resetSignedEvent']>) =>
          base.resetSignedEvent(...args),
        updateText: (...args: Parameters<InMemoryMessageStore['updateText']>) =>
          base.updateText(...args),
        updatePhoto: (...args: Parameters<InMemoryMessageStore['updatePhoto']>) =>
          base.updatePhoto(...args),
        updateSignedEvent: (...args: Parameters<InMemoryMessageStore['updateSignedEvent']>) =>
          base.updateSignedEvent(...args),
        updatePublishState: (...args: Parameters<InMemoryMessageStore['updatePublishState']>) =>
          base.updatePublishState(...args),
        addSats: (...args: Parameters<InMemoryMessageStore['addSats']>) => base.addSats(...args),
        addReceivedSats: (...args: Parameters<InMemoryMessageStore['addReceivedSats']>) =>
          base.addReceivedSats(...args),
        listCreditPayers: (messageId: string) => base.listCreditPayers(messageId),
        previewCreditPayerSnapshot: (
          ...args: Parameters<InMemoryMessageStore['previewCreditPayerSnapshot']>
        ) => base.previewCreditPayerSnapshot(...args),
        sumUnassignedCreditSats: (messageId: string) => base.sumUnassignedCreditSats(messageId),
        listRepayments: (messageId: string) => base.listRepayments(messageId),
        listLoanLedger: (accountId: string) => base.listLoanLedger(accountId),
        markRepaymentPaid: (row: Parameters<InMemoryMessageStore['markRepaymentPaid']>[0]) =>
          base.markRepaymentPaid(row),
        listRepaymentParts: (messageId: string) => base.listRepaymentParts(messageId),
        withAccountLocks: (accountIds, run) => base.withAccountLocks(accountIds, () => run(store)),
        withMessageLock: (messageId, run) => base.withMessageLock(messageId, () => run(store)),
        withRepaymentLock: (messageId, dayIndex, recipientAccountId, run) =>
          base.withRepaymentLock(messageId, dayIndex, recipientAccountId, run),
        markRepaymentPartPaid: (
          ...args: Parameters<InMemoryMessageStore['markRepaymentPartPaid']>
        ) => base.markRepaymentPartPaid(...args),
        isClaimOnlyRepaymentInvoice: (paymentHash, identity) =>
          base.isClaimOnlyRepaymentInvoice(paymentHash, identity),
        settleRepaymentPayment: (paymentHash, receiptEventId, claimedAt, settlement) =>
          base.settleRepaymentPayment(paymentHash, receiptEventId, claimedAt, settlement),
        settleRepaymentPaymentLocked: (paymentHash, receiptEventId, claimedAt, settlement) =>
          base.settleRepaymentPaymentLocked(paymentHash, receiptEventId, claimedAt, settlement),
        closeCredit: (...args: Parameters<InMemoryMessageStore['closeCredit']>) =>
          base.closeCredit(...args),
        claimZapPayment: (...args: Parameters<InMemoryMessageStore['claimZapPayment']>) =>
          base.claimZapPayment(...args),
        zapPaymentReceiptId: (hash: string) => base.zapPaymentReceiptId(hash),
        recordZapReceipt: (...args: Parameters<InMemoryMessageStore['recordZapReceipt']>) =>
          base.recordZapReceipt(...args),
        recordInvoiceAttempt: (...args: Parameters<InMemoryMessageStore['recordInvoiceAttempt']>) =>
          base.recordInvoiceAttempt(...args),
        heartStats: (ids: readonly string[], viewer: string | null) => base.heartStats(ids, viewer),
        heartSenders: (id: string) => base.heartSenders(id),
        listInvoiceAttempts: (limit: number) => base.listInvoiceAttempts(limit),
        listInvoiceAttemptsForMessage: (messageId: string) =>
          base.listInvoiceAttemptsForMessage(messageId),
        listRecentOkInvoiceAttempts: (since: Date, limit: number) =>
          base.listRecentOkInvoiceAttempts(since, limit),
        recordZapIngest: async () => {
          throw new Error('ingest persist boom');
        },
        listZapIngests: (limit: number) => base.listZapIngests(limit),
        findOkInvoiceByPaymentHash: (hash: string) => base.findOkInvoiceByPaymentHash(hash),
        findOkInvoiceByDescription: (messageId: string, description: string) =>
          base.findOkInvoiceByDescription(messageId, description),
        findOkInvoiceByPr: (pr: string) => base.findOkInvoiceByPr(pr),
        updateZapReceiptGift: (...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>) =>
          base.updateZapReceiptGift(...args),
        getZapReceiptGift: (id: string) => base.getZapReceiptGift(id),
        listZapReceiptsAwaitingGiftReply: (limit: number) =>
          base.listZapReceiptsAwaitingGiftReply(limit),
        attributeZapReceipt: (...args: Parameters<InMemoryMessageStore['attributeZapReceipt']>) =>
          base.attributeZapReceipt(...args),
        recordZapper: (...args: Parameters<InMemoryMessageStore['recordZapper']>) =>
          base.recordZapper(...args),
        listZapperPubkeys: (...args: Parameters<InMemoryMessageStore['listZapperPubkeys']>) =>
          base.listZapperPubkeys(...args),
        listZappers: (...args: Parameters<InMemoryMessageStore['listZappers']>) =>
          base.listZappers(...args),
        blockPubkeyAndHideRows: (
          ...args: Parameters<InMemoryMessageStore['blockPubkeyAndHideRows']>
        ) => base.blockPubkeyAndHideRows(...args),
        unblockPubkeyByMessage: (
          ...args: Parameters<InMemoryMessageStore['unblockPubkeyByMessage']>
        ) => base.unblockPubkeyByMessage(...args),
        isPubkeyBlocked: (...args: Parameters<InMemoryMessageStore['isPubkeyBlocked']>) =>
          base.isPubkeyBlocked(...args),
        isZapperPubkey: (...args: Parameters<InMemoryMessageStore['isZapperPubkey']>) =>
          base.isZapperPubkey(...args),
        listBlockedPubkeys: (...args: Parameters<InMemoryMessageStore['listBlockedPubkeys']>) =>
          base.listBlockedPubkeys(...args),
        listBlockedPubkeyRows: (
          ...args: Parameters<InMemoryMessageStore['listBlockedPubkeyRows']>
        ) => base.listBlockedPubkeyRows(...args),
        listUnattributedIndexedReceipts: (
          ...args: Parameters<InMemoryMessageStore['listUnattributedIndexedReceipts']>
        ) => base.listUnattributedIndexedReceipts(...args),
        listInvoiceAttemptsForPayer: (payerAccountId: string) =>
          base.listInvoiceAttemptsForPayer(payerAccountId),
        listIndexedZapIngests: () => base.listIndexedZapIngests(),
        listAuthoredMessages: (accountId: string) => base.listAuthoredMessages(accountId),
        listFundedCredits: () => base.listFundedCredits(),
        listOpenConversationZapEventIds: () => base.listOpenConversationZapEventIds(),
        replacePhotos: (...args: Parameters<InMemoryMessageStore['replacePhotos']>) =>
          base.replacePhotos(...args),
      };
      const querier = new RecordingQuerier();
      querier.events = [
        {
          id: 'r-record-fail',
          pubkey: PROVIDER_PUBKEY,
          kind: 9735,
          tags: [
            ['e', NOTE_EVENT_ID],
            ['bolt11', 'lnbc-ok'],
          ],
        },
      ];
      const paymentHash = '11'.repeat(32);
      mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
      await expect(
        ingest({
          store,
          auth,
          querier,
          urls: URLS,
          timeoutMs: 50,
          now: () => 1,
          fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        }),
      ).resolves.toBeUndefined();
      expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
      expect(await store.zapPaymentReceiptId(paymentHash)).toBeUndefined();
      expect(await store.zapPaymentReceiptId(unrelatedHash)).toBe('unrelated-receipt');
      const events = warn.mock.calls
        .map((call) => call[0])
        .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
        .map((arg) => JSON.parse(arg) as Record<string, unknown>);
      expect(events.some((e) => e['event'] === 'nostr.zap.ingest.record_failed')).toBe(true);
      expect(events.some((e) => e['event'] === 'nostr.zap.indexed')).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('indexes a later receipt when an earlier verify throws', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({ store, auth, accountId: 'acc-err' });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-err-1',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-1'],
        ],
      },
      {
        id: 'r-err-2',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-2'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    let calls = 0;
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      verifyReceipt: () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('verify boom');
        }
        return true;
      },
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(21);
  });

  it('rejects unsigned frames when using the default verifier', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({ store, auth, accountId: 'acc-unsigned' });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-unsigned',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-unsigned'],
        ],
      },
      {
        id: 'dd'.repeat(32),
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-unsigned'],
        ],
        created_at: 1,
        sig: '',
      },
      {
        id: 'cc'.repeat(32),
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-bad-sig'],
        ],
        created_at: 1,
        sig: '11'.repeat(64),
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await indexOpenZapReceipts({
      store,
      auth,
      lnurlServer: LNURL_SERVER,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(0);
  });

  it('indexes a schnorr-signed 9735 with the default verifier', async () => {
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    const signed = finalizeEvent(
      {
        kind: 9735,
        content: '',
        created_at: 1_700_000_000,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-signed'],
        ],
      },
      secret,
    );
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-signed',
      lightningAddress: 'signed@example.com',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: signed.id,
        pubkey: signed.pubkey,
        kind: signed.kind,
        tags: signed.tags,
        content: signed.content,
        created_at: signed.created_at,
        sig: signed.sig,
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await indexOpenZapReceipts({
      store,
      auth,
      lnurlServer: LNURL_SERVER,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(pubkey),
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(21);
  });

  it('records ingest error with null receiptPubkey when pubkey is not a string', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({ store, auth, accountId: 'acc-pubkey-type' });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-bad-pubkey',
        pubkey: 1 as unknown as string,
        kind: 9735,
        tags: [['e', NOTE_EVENT_ID]],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      verifyReceipt: () => {
        throw new Error('verify boom');
      },
    });
    const rows = await store.listZapIngests(10);
    const row = rows.find((item) => item.receiptId === 'r-bad-pubkey');
    expect(row?.outcome).toBe('rejected');
    expect(row?.reason).toBe('pubkey');
    expect(row?.receiptPubkey).toBeNull();
  });

  it('enqueues a zap push for the author when a receipt is newly indexed', async () => {
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    const signed = finalizeEvent(
      {
        kind: 9735,
        content: '',
        created_at: 1_700_000_000,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-signed-push'],
        ],
      },
      secret,
    );
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-zap-push',
      lightningAddress: 'zap-push@example.com',
    });
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/author',
      accountId: 'acc-zap-push',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(1),
      sessionToken: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: signed.id,
        pubkey: signed.pubkey,
        kind: signed.kind,
        tags: signed.tags,
        content: signed.content,
        created_at: signed.created_at,
        sig: signed.sig,
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await indexOpenZapReceipts({
      store,
      auth,
      lnurlServer: LNURL_SERVER,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(pubkey),
      pushStore,
    });
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(21);
    const claimed = await pushStore.claimPending(20, 2, 60_000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.accountId).toBe('acc-zap-push');
    expect(claimed[0]?.type).toBe('zap');
  });

  it('skips the invoice payer on zap notify and still notifies the note author', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-zap-payer-skip',
      lightningAddress: 'zap-payer-skip@example.com',
      messageId: 'm-zap-payer-skip',
    });
    await auth.createAccount({
      id: 'payer-zap-skip',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-zap-skip'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-zap-payer-skip',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-zap-skip',
      authorAccountId: 'acc-zap-payer-skip',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-zap-payer-skip',
      paymentHash: 'a1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const notifications = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/author',
      accountId: 'acc-zap-payer-skip',
      p256dh: 'p',
      auth: 'a',
      createdAt: new Date(1),
      sessionToken: null,
    });
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/payer',
      accountId: 'payer-zap-skip',
      p256dh: 'p',
      auth: 'a',
      createdAt: new Date(1),
      sessionToken: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-zap-payer-skip',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-zap-payer-skip'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'a1'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
      pushStore,
    });
    const forAuthor = await notifications.listByRecipient('acc-zap-payer-skip', 10);
    const forPayer = await notifications.listByRecipient('payer-zap-skip', 10);
    expect(forPayer.filter((row) => row.type === 'zap')).toEqual([]);
    expect(forAuthor.filter((row) => row.type === 'zap')).toHaveLength(1);
  });

  it('creates one zap notification and no forum_reply for a gift-only zap', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-one-notify-empty',
      lightningAddress: 'zap-one-notify-empty@example.com',
      messageId: 'm-one-notify-empty',
    });
    await auth.createAccount({
      id: 'payer-one-notify-empty',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-one-notify-empty'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-one-notify-empty',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-one-notify-empty',
      authorAccountId: 'acc-one-notify-empty',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-one-notify-empty',
      paymentHash: 'a2'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-one-notify-empty',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-one-notify-empty'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'a2'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    const forAuthor = await notifications.listByRecipient('acc-one-notify-empty', 10);
    const forPayer = await notifications.listByRecipient('payer-one-notify-empty', 10);
    expect(forAuthor.filter((row) => row.type === 'zap')).toHaveLength(1);
    expect(forAuthor.filter((row) => row.type === 'forum_reply')).toEqual([]);
    expect(forPayer.filter((row) => row.type === 'zap')).toEqual([]);
    expect(forPayer.filter((row) => row.type === 'forum_reply')).toEqual([]);
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe('');
  });

  it('skips notifyZap and creates a compose post for a platform-note ingest', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'acc-ingest-platform',
      lightningAddress: 'platform-ingest@example.com',
      messageId: 'm-ingest-platform',
    });
    const platform = await auth.getAccount('acc-ingest-platform');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: feeId,
    });
    await auth.createAccount({
      id: 'payer-ingest-platform',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada-ingest-platform',
      walletRequired: true,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-ingest-platform'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'payer-ingest-platform', 'ada-ingest-platform');
    await store.recordInvoiceAttempt({
      id: 'inv-ingest-platform',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: feeId,
      payerAccountId: 'payer-ingest-platform',
      authorAccountId: 'acc-ingest-platform',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'Hello from Ada' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-ingest-platform',
      paymentHash: 'c1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const notifications = new InMemoryNotificationStore();
    const spendPing = { ping: vi.fn(async () => undefined) };
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-ingest-platform',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-ingest-platform'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c1'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
      spendPing,
      postLimiter: new PostRateLimiter(),
    });
    const created = (await store.listLatest(20)).find((row) => row.text === 'Hello from Ada');
    expect(created?.parentId).toBeNull();
    expect(created?.accountId).toBe('payer-ingest-platform');
    expect(created?.sats).toBe(0);
    expect(spendPing.ping).toHaveBeenCalledTimes(0);
    const forPlatform = await notifications.listByRecipient('acc-ingest-platform', 10);
    expect(forPlatform.filter((row) => row.type === 'zap')).toEqual([]);
    expect(forPlatform.filter((row) => row.type === 'forum_post')).toHaveLength(1);
  });

  it('still queries the platform profile event after it ages out of listLatest', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileEventId = 'ab'.repeat(32);
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'acc-aged-platform',
      eventId: profileEventId,
      lightningAddress: 'platform-aged@example.com',
      messageId: 'm-aged-platform',
    });
    const platform = await auth.getAccount('acc-aged-platform');
    expect(platform).toBeDefined();
    await auth.updateAccount({
      ...platform!,
      isPlatform: true,
      profileMessageId: feeId,
    });
    await auth.createAccount({
      id: 'payer-aged-platform',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada-aged-platform',
      walletRequired: true,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-aged-platform'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'payer-aged-platform', 'ada-aged-platform');
    const newer = new Date('2026-09-21T00:00:00.000Z');
    for (let i = 0; i < MESSAGE_LIST_LIMIT; i += 1) {
      const n = i.toString(16).padStart(2, '0');
      await store.create({
        id: `m-aged-newer-${n}`,
        accountId: 'acc-aged-platform',
        name: 'Ada',
        text: `newer ${n}`,
        createdAt: newer,
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        eventId: `${n}${'c'.repeat(62)}`,
      });
    }
    expect((await store.listLatest(MESSAGE_LIST_LIMIT)).some((row) => row.id === feeId)).toBe(
      false,
    );
    await store.recordInvoiceAttempt({
      id: 'inv-aged-platform',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: feeId,
      payerAccountId: 'payer-aged-platform',
      authorAccountId: 'acc-aged-platform',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'Aged compose' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-aged-platform',
      paymentHash: 'c2'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const queried: string[][] = [];
    const querier = {
      query: async (
        filter: Record<string, unknown>,
        _urls: readonly string[],
        _timeoutMs: number,
      ) => {
        const chunk = Array.isArray(filter['#e'])
          ? filter['#e'].filter((id): id is string => typeof id === 'string')
          : [];
        queried.push(chunk);
        if (!chunk.includes(profileEventId)) {
          return [];
        }
        return [
          {
            id: 'r-aged-platform',
            pubkey: PROVIDER_PUBKEY,
            kind: 9735,
            tags: [
              ['e', profileEventId],
              ['bolt11', 'lnbc-aged-platform'],
            ],
          },
        ];
      },
    };
    mockedDecode.mockReturnValue({ paymentHash: 'c2'.repeat(32), amountMsat: 1000 });
    const composeAt = newer.getTime() + 1_000;
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => composeAt,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      postLimiter: new PostRateLimiter(),
    });
    expect(queried.some((chunk) => chunk.includes(profileEventId))).toBe(true);
    const created = (await store.listLatest(MESSAGE_LIST_LIMIT)).find(
      (row) => row.text === 'Aged compose',
    );
    expect(created?.parentId).toBeNull();
    expect(created?.accountId).toBe('payer-aged-platform');
    expect(created?.sats).toBe(0);
  });

  it('creates one zap notification and no forum_reply for a zap with a NIP-57 comment', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-one-notify-comment',
      lightningAddress: 'zap-one-notify-comment@example.com',
      messageId: 'm-one-notify-comment',
    });
    await auth.createAccount({
      id: 'payer-one-notify-comment',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-one-notify-comment'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-one-notify-comment',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-one-notify-comment',
      authorAccountId: 'acc-one-notify-comment',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-one-notify-comment',
      paymentHash: 'a3'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-one-notify-comment',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-one-notify-comment'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'a3'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    const forAuthor = await notifications.listByRecipient('acc-one-notify-comment', 10);
    const forPayer = await notifications.listByRecipient('payer-one-notify-comment', 10);
    expect(forAuthor.filter((row) => row.type === 'zap')).toHaveLength(1);
    expect(forAuthor.filter((row) => row.type === 'forum_reply')).toEqual([]);
    expect(forPayer.filter((row) => row.type === 'zap')).toEqual([]);
    expect(forPayer.filter((row) => row.type === 'forum_reply')).toEqual([]);
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe('thanks');
  });

  it('indexes sats even when zap push enqueue throws', async () => {
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    const signed = finalizeEvent(
      {
        kind: 9735,
        content: '',
        created_at: 1_700_000_000,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-signed-push-fail'],
        ],
      },
      secret,
    );
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-zap-push-fail',
      lightningAddress: 'zap-push-fail@example.com',
    });
    const pushStore = new InMemoryPushStore();
    pushStore.enqueue = async () => {
      throw new Error('enqueue failed');
    };
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/author',
      accountId: 'acc-zap-push-fail',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(1),
      sessionToken: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: signed.id,
        pubkey: signed.pubkey,
        kind: signed.kind,
        tags: signed.tags,
        content: signed.content,
        created_at: signed.created_at,
        sig: signed.sig,
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await indexOpenZapReceipts({
      store,
      auth,
      lnurlServer: LNURL_SERVER,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(pubkey),
      pushStore,
    });
    warn.mockRestore();
    expect((await store.getByEventId(NOTE_EVENT_ID))?.sats).toBe(21);
  });

  it('keeps account zap resolution when invoice inspection lacks a description hash', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'inspect-null-author',
      lightningAddress: 'inspect-null-author@example.com',
      messageId: 'inspect-null-parent',
    });
    await auth.createAccount({
      id: 'inspect-null-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Iris',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('inspect-null-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inspect-null-invoice',
      createdAt: new Date('2026-09-18T10:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'inspect-null-payer',
      authorAccountId: 'inspect-null-author',
      amountSats: 21,
      lightningAddress: 'inspect-null-author@example.com',
      zapRequest: { content: 'inspection fallback' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-inspect-null',
      paymentHash: 'a4'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'inspect-null-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-inspect-null'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'a4'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue(null);

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(mockedInspect).toHaveBeenCalledWith('lnbc-inspect-null');
    expect(await store.listReplies(parentId)).toEqual([
      expect.objectContaining({ accountId: 'inspect-null-payer', text: 'inspection fallback' }),
    ]);
  });

  it('resolves a remembered receipt without an e tag using an empty note event id', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'remembered-no-e-author',
      lightningAddress: 'remembered-no-e-author@example.com',
      messageId: 'remembered-no-e-parent',
    });
    await auth.createAccount({
      id: 'remembered-no-e-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Nia',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('remembered-no-e-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'remembered-no-e-invoice',
      createdAt: new Date('2026-09-18T10:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'remembered-no-e-payer',
      authorAccountId: 'remembered-no-e-author',
      amountSats: 21,
      lightningAddress: 'remembered-no-e-author@example.com',
      zapRequest: { content: 'no e retry' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-remembered-no-e',
      paymentHash: 'a5'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const receipt: NostrEventFrame = {
      id: 'remembered-no-e-receipt',
      pubkey: PROVIDER_PUBKEY,
      kind: 9735,
      tags: [['bolt11', 'lnbc-remembered-no-e']],
    };
    mockedDecode.mockReturnValue({ paymentHash: 'a5'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue(null);
    await indexZapReceipt({
      store,
      messageId: parentId,
      receipt,
      providerPubkey: PROVIDER_PUBKEY,
      amountSats: 21,
      receiptEvent: { ...receipt },
    });
    const querier = new RecordingQuerier();
    querier.events = [receipt];

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(await store.listReplies(parentId)).toEqual([
      expect.objectContaining({ accountId: 'remembered-no-e-payer', text: 'no e retry' }),
    ]);
  });

  it('creates a gift-only reply from an ok invoice after indexing', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-gift-parent',
      lightningAddress: 'zap-gift-parent@example.com',
      messageId: 'm-gift-parent',
    });
    await auth.createAccount({
      id: 'payer-gift',
      linkingKey: null,
      role: 'basis',
      name: 'Bob',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-gift'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-gift',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-gift',
      authorAccountId: 'acc-gift-parent',
      amountSats: 21,
      lightningAddress: 'zap-gift-parent@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-gift',
      paymentHash: '33'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-gift',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-gift'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '33'.repeat(32), amountMsat: 21_000 });
    const pushStore = new InMemoryPushStore();
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      pushStore,
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.accountId).toBe('payer-gift');
    expect(replies[0]?.text).toBe('');
    expect(replies[0]?.sats).toBe(21);
    expect(replies[0]?.nostrPublishState).toBe('skipped');
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([]);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      pushStore,
    });
    expect(await store.listReplies(parentId)).toHaveLength(1);
  });

  it('does not insert a nested gift-reply when the zapped note is a reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-gift-reply-parent',
      lightningAddress: 'zap-gift-reply-parent@example.com',
      messageId: 'm-gift-reply-parent',
    });
    const replyEventId = 'dd'.repeat(32);
    const replyId = 'm-gift-reply-child';
    await store.create({
      id: replyId,
      accountId: 'acc-gift-reply-parent',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-08-28T00:00:01.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: replyEventId,
    });
    await auth.createAccount({
      id: 'payer-gift-reply',
      linkingKey: null,
      role: 'basis',
      name: 'Bob',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-gift-reply'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-gift-reply',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: replyId,
      payerAccountId: 'payer-gift-reply',
      authorAccountId: 'acc-gift-reply-parent',
      amountSats: 21,
      lightningAddress: 'zap-gift-reply-parent@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-gift-reply',
      paymentHash: '44'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-gift-reply',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', replyEventId],
          ['bolt11', 'lnbc-gift-reply'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '44'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(replyId))?.sats).toBe(0);
    expect((await store.getById(replyId))?.receivedSats).toBe(21);
    expect(await store.listReplies(replyId)).toEqual([]);
    const siblings = await store.listReplies(parentId);
    expect(siblings).toHaveLength(1);
    expect(siblings[0]?.id).toBe(replyId);
  });

  it('does not occupy the gift-reply retry queue when the zapped note is a reply', async () => {
    class HoldRetryStore extends InMemoryMessageStore {
      payerWrites: Array<string | null> = [];

      override updateZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['updateZapReceiptGift']> {
        if (args[0] === 'r-queue-drop-reply' && args[1].payerAccountId !== undefined) {
          this.payerWrites.push(args[1].payerAccountId);
        }
        return super.updateZapReceiptGift(...args);
      }

      override listZapReceiptsAwaitingGiftReply(
        _limit: number,
      ): ReturnType<InMemoryMessageStore['listZapReceiptsAwaitingGiftReply']> {
        // Keep retryGiftReplies from dropping the reply receipt itself.
        return Promise.resolve([]);
      }

      peekZapReceiptsAwaitingGiftReply(
        limit: number,
      ): ReturnType<InMemoryMessageStore['listZapReceiptsAwaitingGiftReply']> {
        return super.listZapReceiptsAwaitingGiftReply(limit);
      }
    }
    const store = new HoldRetryStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-queue-drop-parent',
      lightningAddress: 'zap-queue-drop-parent@example.com',
      messageId: 'm-queue-drop-parent',
    });
    const topAwaitId = await seedStore({
      store,
      auth,
      accountId: 'acc-queue-drop-parent',
      lightningAddress: 'zap-queue-drop-parent@example.com',
      messageId: 'm-queue-drop-top',
      eventId: 'ce'.repeat(32),
      createAccount: false,
    });
    await store.recordZapReceipt('r-queue-drop-top', topAwaitId, 7, null);
    await store.updateZapReceiptGift('r-queue-drop-top', {
      payerAccountId: 'payer-queue-drop-top',
    });
    const replyEventId = 'cd'.repeat(32);
    const replyId = 'm-queue-drop-child';
    await store.create({
      id: replyId,
      accountId: 'acc-queue-drop-parent',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-08-28T00:00:01.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: replyEventId,
    });
    await auth.createAccount({
      id: 'payer-queue-drop',
      linkingKey: null,
      role: 'basis',
      name: 'Bob',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-queue-drop'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-queue-drop',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: replyId,
      payerAccountId: 'payer-queue-drop',
      authorAccountId: 'acc-queue-drop-parent',
      amountSats: 21,
      lightningAddress: 'zap-queue-drop-parent@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-queue-drop',
      paymentHash: 'cf'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-queue-drop-reply',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', replyEventId],
          ['bolt11', 'lnbc-queue-drop'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'cf'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(replyId))?.sats).toBe(0);
    expect((await store.getById(replyId))?.receivedSats).toBe(21);
    expect(await store.listReplies(replyId)).toEqual([]);
    const gift = await store.getZapReceiptGift('r-queue-drop-reply');
    expect(gift?.payerAccountId).toBeNull();
    expect(gift?.giftReplyId).toBeNull();
    expect(store.payerWrites).toEqual([null]);
    expect(await store.peekZapReceiptsAwaitingGiftReply(10)).toEqual([
      {
        receiptEventId: 'r-queue-drop-top',
        messageId: topAwaitId,
        sats: 7,
        payerAccountId: 'payer-queue-drop-top',
        payerPubkey: null,
        zapRequestId: null,
        receiptCreatedAt: null,
        comment: '',
      },
    ]);
  });

  it('queries a reply eventId and does not insert a nested gift-reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-gift-watch-parent',
      lightningAddress: 'zap-gift-watch-parent@example.com',
      messageId: 'm-gift-watch-parent',
    });
    const replyEventId = 'bb'.repeat(32);
    const replyId = 'm-gift-watch-child';
    await store.create({
      id: replyId,
      accountId: 'acc-gift-watch-parent',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-08-28T00:00:01.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: replyEventId,
    });
    await store.create({
      id: 'm-gift-watch-unsigned-parent',
      accountId: 'acc-gift-watch-parent',
      name: 'Ada',
      text: 'unsigned parent',
      createdAt: new Date('2026-08-28T00:00:02.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: null,
    });
    await store.create({
      id: 'm-gift-watch-null-child',
      accountId: 'acc-gift-watch-parent',
      name: 'Ada',
      text: 'null eventId child',
      createdAt: new Date('2026-08-28T00:00:03.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'm-gift-watch-unsigned-parent',
      eventId: null,
    });
    await store.create({
      id: 'm-gift-watch-empty-child',
      accountId: 'acc-gift-watch-parent',
      name: 'Ada',
      text: 'empty eventId child',
      createdAt: new Date('2026-08-28T00:00:04.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'm-gift-watch-unsigned-parent',
      eventId: '',
    });
    await auth.createAccount({
      id: 'payer-gift-watch',
      linkingKey: null,
      role: 'basis',
      name: 'Bob',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-gift-watch'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-gift-watch',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: replyId,
      payerAccountId: 'payer-gift-watch',
      authorAccountId: 'acc-gift-watch-parent',
      amountSats: 21,
      lightningAddress: 'zap-gift-watch-parent@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-gift-watch',
      paymentHash: '55'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-gift-watch',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', replyEventId],
          ['bolt11', 'lnbc-gift-watch'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '55'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(
      querier.calls.some((call) => {
        const tagged = call.filter['#e'];
        return Array.isArray(tagged) && tagged.includes(replyEventId);
      }),
    ).toBe(true);
    expect((await store.getById(replyId))?.sats).toBe(0);
    expect((await store.getById(replyId))?.receivedSats).toBe(21);
    expect(await store.listReplies(replyId)).toEqual([]);
    const siblings = await store.listReplies(parentId);
    expect(siblings).toHaveLength(1);
    expect(siblings[0]?.id).toBe(replyId);
  });

  it('queries a reply whose parent has left listLatest', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-reply-window-old',
      lightningAddress: 'zap-reply-window-old@example.com',
      messageId: 'm-reply-window-old',
    });
    const newer = new Date('2026-09-21T00:00:00.000Z');
    for (let i = 0; i < MESSAGE_LIST_LIMIT; i += 1) {
      const n = i.toString(16).padStart(2, '0');
      await store.create({
        id: `m-reply-window-newer-${n}`,
        accountId: 'acc-reply-window-old',
        name: 'Ada',
        text: `newer ${n}`,
        createdAt: newer,
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        eventId: `${n}${'d'.repeat(62)}`,
      });
    }
    expect((await store.listLatest(MESSAGE_LIST_LIMIT)).some((row) => row.id === parentId)).toBe(
      false,
    );
    const replyEventId = 'bb'.repeat(32);
    const replyId = 'm-reply-window-old-child';
    await store.create({
      id: replyId,
      accountId: 'acc-reply-window-old',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-09-22T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: replyEventId,
    });
    await auth.createAccount({
      id: 'payer-reply-window-old',
      linkingKey: null,
      role: 'basis',
      name: 'Bob',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-reply-window-old'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-reply-window-old',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: replyId,
      payerAccountId: 'payer-reply-window-old',
      authorAccountId: 'acc-reply-window-old',
      amountSats: 21,
      lightningAddress: 'zap-reply-window-old@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-reply-window-old',
      paymentHash: '55'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-reply-window-old',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', replyEventId],
          ['bolt11', 'lnbc-reply-window-old'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '55'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(
      querier.calls.some((call) => {
        const tagged = call.filter['#e'];
        return Array.isArray(tagged) && tagged.includes(replyEventId);
      }),
    ).toBe(true);
    expect((await store.getById(replyId))?.sats).toBe(0);
    expect((await store.getById(replyId))?.receivedSats).toBe(21);
    expect(await store.listReplies(replyId)).toEqual([]);
  });

  it('still queries a child of listLatest when newer replies fill listRecentReplies', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const otherParentId = 'm-reply-window-other';
    await store.create({
      id: otherParentId,
      accountId: 'acc-reply-window-fresh',
      name: 'Ada',
      text: 'other parent',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: '11'.repeat(32),
    });
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-reply-window-fresh',
      lightningAddress: 'zap-reply-window-fresh@example.com',
      messageId: 'm-reply-window-fresh',
    });
    expect((await store.listLatest(MESSAGE_LIST_LIMIT)).some((row) => row.id === parentId)).toBe(
      true,
    );
    const replyEventId = 'cc'.repeat(32);
    const replyId = 'm-reply-window-fresh-child';
    await store.create({
      id: replyId,
      accountId: 'acc-reply-window-fresh',
      name: 'Ada',
      text: 'old child',
      createdAt: new Date('2026-08-01T00:00:01.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: replyEventId,
    });
    const newer = new Date('2026-09-21T00:00:00.000Z');
    for (let i = 0; i < MESSAGE_LIST_LIMIT; i += 1) {
      const n = i.toString(16).padStart(2, '0');
      await store.create({
        id: `m-reply-window-filler-${n}`,
        accountId: 'acc-reply-window-fresh',
        name: 'Ada',
        text: `filler ${n}`,
        createdAt: newer,
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        parentId: otherParentId,
        eventId: `${n}${'f'.repeat(62)}`,
      });
    }
    expect(
      (await store.listRecentReplies(MESSAGE_LIST_LIMIT)).some((row) => row.id === replyId),
    ).toBe(false);
    await auth.createAccount({
      id: 'payer-reply-window-fresh',
      linkingKey: null,
      role: 'basis',
      name: 'Cara',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-reply-window-fresh'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-reply-window-fresh',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: replyId,
      payerAccountId: 'payer-reply-window-fresh',
      authorAccountId: 'acc-reply-window-fresh',
      amountSats: 21,
      lightningAddress: 'zap-reply-window-fresh@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-reply-window-fresh',
      paymentHash: '66'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-reply-window-fresh',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', replyEventId],
          ['bolt11', 'lnbc-reply-window-fresh'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '66'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(
      querier.calls.some((call) => {
        const tagged = call.filter['#e'];
        return Array.isArray(tagged) && tagged.includes(replyEventId);
      }),
    ).toBe(true);
    expect((await store.getById(replyId))?.sats).toBe(0);
    expect((await store.getById(replyId))?.receivedSats).toBe(21);
  });

  it('skips recent replies that have no event id', async () => {
    class BlankRecentReplyStore extends InMemoryMessageStore {
      override async listRecentReplies(limit: number): Promise<MessageRow[]> {
        const rows = await super.listRecentReplies(limit);
        const sample = rows[0];
        if (sample === undefined) {
          return rows;
        }
        return [
          { ...sample, id: 'blank-null', eventId: null },
          { ...sample, id: 'blank-empty', eventId: '' },
          ...rows,
        ];
      }
    }
    const store = new BlankRecentReplyStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-reply-window-blank',
      lightningAddress: 'zap-reply-window-blank@example.com',
      messageId: 'm-reply-window-blank',
    });
    const replyEventId = '99'.repeat(32);
    const replyId = 'm-reply-window-blank-child';
    await store.create({
      id: replyId,
      accountId: 'acc-reply-window-blank',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-09-22T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: replyEventId,
    });
    await auth.createAccount({
      id: 'payer-reply-window-blank',
      linkingKey: null,
      role: 'basis',
      name: 'Bob',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-reply-window-blank'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-reply-window-blank',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: replyId,
      payerAccountId: 'payer-reply-window-blank',
      authorAccountId: 'acc-reply-window-blank',
      amountSats: 21,
      lightningAddress: 'zap-reply-window-blank@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-reply-window-blank',
      paymentHash: '77'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-reply-window-blank',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', replyEventId],
          ['bolt11', 'lnbc-reply-window-blank'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '77'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(
      querier.calls.some((call) => {
        const tagged = call.filter['#e'];
        return Array.isArray(tagged) && tagged.includes(replyEventId);
      }),
    ).toBe(true);
    expect(
      querier.calls.some((call) => {
        const tagged = call.filter['#e'];
        return Array.isArray(tagged) && tagged.includes('');
      }),
    ).toBe(false);
    expect((await store.getById(replyId))?.sats).toBe(0);
    expect((await store.getById(replyId))?.receivedSats).toBe(21);
    expect(await store.listReplies(replyId)).toEqual([]);
  });

  it('retries a pending gift reply on the next tick', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-retry-parent',
      lightningAddress: 'zap-retry-parent@example.com',
      messageId: 'm-retry-parent',
    });
    await auth.createAccount({
      id: 'payer-retry',
      linkingKey: null,
      role: 'basis',
      name: 'Cara',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-retry'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordZapReceipt('r-retry', parentId, 7, null);
    await store.updateZapReceiptGift('r-retry', {
      payerAccountId: 'payer-retry',
      comment: 'keep going',
    });
    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe('keep going');
    expect(replies[0]?.nostrPublishState).toBe('pending');
    expect(replies[0]?.sats).toBe(7);
  });

  it('skips retry insert when the pending receipt parent is a reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-retry-reply-parent',
      lightningAddress: 'zap-retry-reply-parent@example.com',
      messageId: 'm-retry-reply-parent',
    });
    const replyId = 'm-retry-reply-child';
    await store.create({
      id: replyId,
      accountId: 'acc-retry-reply-parent',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-08-28T00:00:01.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: 'cc'.repeat(32),
    });
    await auth.createAccount({
      id: 'payer-retry-reply',
      linkingKey: null,
      role: 'basis',
      name: 'Cara',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-retry-reply'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordZapReceipt('r-retry-reply', replyId, 7, null);
    await store.updateZapReceiptGift('r-retry-reply', {
      payerAccountId: 'payer-retry-reply',
      comment: 'keep going',
    });
    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    expect(await store.listReplies(replyId)).toEqual([]);
    const siblings = await store.listReplies(parentId);
    expect(siblings).toHaveLength(1);
    expect(siblings[0]?.id).toBe(replyId);
    expect((await store.getById(replyId))?.sats).toBe(0);
    expect((await store.getById(replyId))?.receivedSats).toBe(7);
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([]);
  });

  it('dequeues a pending external payer when its parent is hidden', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'retry-hidden-external-author',
      messageId: 'retry-hidden-external-parent',
    });
    const receiptId = 'retry-hidden-external-receipt';
    const payerPubkey = 'b6'.repeat(32);
    await store.recordZapReceipt(receiptId, parentId, 21, null);
    await store.attributeZapReceipt(receiptId, {
      payerPubkey,
      zapRequestId: 'b7'.repeat(32),
      comment: 'hidden retry',
    });
    await store.markDeleted(parentId, new Date(2), 'retry-hidden-moderator');

    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: failFetch(),
    });

    expect((await store.getZapReceiptGift(receiptId))?.payerPubkey).toBeNull();
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('dequeues a pending external payer when its parent is a reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'retry-reply-external-author',
      eventId: 'b8'.repeat(32),
      messageId: 'retry-reply-external-parent',
    });
    const replyId = 'retry-reply-external-child';
    await store.create({
      id: replyId,
      accountId: 'retry-reply-external-author',
      name: 'Ada',
      text: 'child',
      createdAt: new Date('2026-09-18T10:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: NOTE_EVENT_ID,
    });
    const receiptId = 'retry-reply-external-receipt';
    await store.recordZapReceipt(receiptId, replyId, 21, null);
    await store.attributeZapReceipt(receiptId, {
      payerPubkey: 'b9'.repeat(32),
      zapRequestId: 'ba'.repeat(32),
      comment: 'reply retry',
    });

    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: failFetch(),
    });

    expect((await store.getZapReceiptGift(receiptId))?.payerPubkey).toBeNull();
    expect(await store.listReplies(replyId)).toEqual([]);
  });

  it('clears a blocked external payer without a reply on this and a later retry tick', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'retry-blocked-external-author',
      messageId: 'retry-blocked-external-parent',
    });
    const receiptId = 'retry-blocked-external-receipt';
    const payerPubkey = '9c67a2e14d8f305b71c694e2af83d0574b2e9c116fd37a508ce429db65f184aa';

    await store.recordZapReceipt(receiptId, parentId, 21, null);
    await store.attributeZapReceipt(receiptId, {
      payerPubkey,
      zapRequestId: '2a8d5e71c4930fb6e17c4a925bd8603f74e1a9c50d6b328fac9574e163b20df8',
      comment: 'blocked retry',
    });
    await store.blockPubkeyAndHideRows(
      payerPubkey,
      new Date(1),
      'retry-blocked-staff',
      'retry-blocked-external-parent',
    );

    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: failFetch(),
    });

    expect((await store.getZapReceiptGift(receiptId))?.payerPubkey).toBeNull();
    expect(await store.listReplies(parentId)).toEqual([]);
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect((await store.getZapReceiptGift(receiptId))?.giftReplyId).toBeNull();

    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: failFetch(),
    });

    expect((await store.getZapReceiptGift(receiptId))?.payerPubkey).toBeNull();
    expect(await store.listReplies(parentId)).toEqual([]);
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect((await store.getZapReceiptGift(receiptId))?.giftReplyId).toBeNull();
  });

  it('lets an in-flight block win before a retried external gift reply is created', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'retry-block-race-author',
      messageId: 'retry-block-race-parent',
    });
    const receiptId = 'retry-block-race-receipt';
    const payerPubkey = getPublicKey(generateSecretKey());
    await store.recordZapReceipt(receiptId, parentId, 21, null);
    await store.attributeZapReceipt(receiptId, {
      payerPubkey,
      zapRequestId: '53'.repeat(32),
      comment: 'retry block race',
    });
    let releaseProfile: () => void = () => {};
    const profileHeld = new Promise<void>((resolve) => {
      releaseProfile = resolve;
    });
    let enterProfile: () => void = () => {};
    const profileEntered = new Promise<void>((resolve) => {
      enterProfile = resolve;
    });
    const querier = new RecordingQuerier();
    querier.query = async (): Promise<NostrEventFrame[]> => {
      enterProfile();
      await profileHeld;
      return [];
    };

    const pending = ingest({
      store,
      auth,
      querier,
      urls: [],
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: failFetch(),
    });
    await profileEntered;
    await store.blockPubkeyAndHideRows(
      payerPubkey,
      new Date(1_700_000_200_000),
      'retry-block-race-staff',
      'retry-block-race-message',
    );
    releaseProfile();
    await pending;

    expect(await store.listReplies(parentId)).toEqual([]);
    expect(await store.getZapReceiptGift(receiptId)).toMatchObject({
      payerPubkey: null,
      giftReplyId: null,
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
  });

  it('retries a pending external payer directly from the retry queue', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'retry-live-external-author',
      messageId: 'retry-live-external-parent',
    });
    const receiptId = 'retry-live-external-receipt';
    const payerPubkey = 'bb'.repeat(32);
    await store.recordZapReceipt(receiptId, parentId, 21, null);
    await store.recordZapper(payerPubkey, receiptId, new Date(1_700_000_100_000));
    await store.attributeZapReceipt(receiptId, {
      payerPubkey,
      zapRequestId: 'bc'.repeat(32),
      comment: 'live retry',
    });

    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: failFetch(),
    });

    expect(await store.listReplies(parentId)).toEqual([
      expect.objectContaining({
        accountId: null,
        authorPubkey: payerPubkey,
        text: 'live retry',
        nostrPublishState: 'skipped',
      }),
    ]);
    expect((await store.getZapReceiptGift(receiptId))?.giftReplyId).not.toBeNull();
  });

  it('skips a defensive retry row that has neither payer kind', async () => {
    const receiptId = 'retry-no-payer-receipt';
    const parentId = 'retry-no-payer-parent';
    class NoPayerRetryStore extends InMemoryMessageStore {
      override listZapReceiptsAwaitingGiftReply(_limit: number): Promise<ZapReceiptGiftRow[]> {
        return Promise.resolve([
          {
            receiptEventId: receiptId,
            messageId: parentId,
            sats: 21,
            payerAccountId: null,
            payerPubkey: null,
            zapRequestId: null,
            receiptCreatedAt: null,
            comment: 'must skip',
          },
        ]);
      }
    }
    const store = new NoPayerRetryStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'retry-no-payer-author',
      messageId: parentId,
    });
    const update = vi.spyOn(store, 'updateZapReceiptGift');
    const create = vi.spyOn(store, 'create');

    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: failFetch(),
    });

    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('does not create a reply when no payer can be resolved', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-anon-parent',
      lightningAddress: 'zap-anon-parent@example.com',
      messageId: 'm-anon-parent',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-anon',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-anon'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '55'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('creates a reply from a verified 9734 description when no invoice matches', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-damus-parent',
      lightningAddress: 'zap-damus-parent@example.com',
      messageId: 'm-damus-parent',
    });
    const zapSecret = generateSecretKey();
    const zapPub = getPublicKey(zapSecret);
    await auth.createAccount({
      id: 'payer-damus',
      linkingKey: null,
      role: 'basis',
      name: null,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-damus'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await auth.setNostrKeyIfAbsent('payer-damus', {
      pubkey: zapPub,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    const zapReq = finalizeEvent(
      {
        kind: 9734,
        content: 'from damus',
        created_at: 1_700_000_000,
        tags: [['p', 'aa'.repeat(32)]],
      },
      zapSecret,
    );
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-damus',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-damus'],
          ['description', JSON.stringify(zapReq)],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '66'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.accountId).toBe('payer-damus');
    expect(replies[0]?.text).toBe('from damus');
  });

  it('restarts a paused A-to-B payer resolution after a concurrent B-to-C merge', async () => {
    const sourceId = 'payer-zap-merge-source';
    const intermediateId = 'payer-zap-merge-intermediate';
    const survivorId = 'payer-zap-merge-survivor';
    const fixture = externalZapFixture({
      receiptId: 'r-member-merge-before-insert',
      bolt11: 'lnbc-member-merge-before-insert',
      content: 'merged member gift',
    });
    let resumeIntermediateResolution = (): void => undefined;
    const intermediateResolutionGate = new Promise<void>((resolve) => {
      resumeIntermediateResolution = resolve;
    });
    let intermediateResolved = (): void => undefined;
    const intermediateResolvedGate = new Promise<void>((resolve) => {
      intermediateResolved = resolve;
    });
    class MergeDuringSettlementAuthStore extends InMemoryAuthStore {
      readonly payerLookups: string[] = [];
      mergedToIntermediate = false;
      mergedToSurvivor = false;

      override async getAccountByPubkey(pubkey: string): Promise<Account | undefined> {
        const payer = await super.getAccountByPubkey(pubkey);
        if (pubkey === fixture.pubkey) {
          this.payerLookups.push(payer?.id ?? 'missing');
          if (payer?.id === intermediateId && this.payerLookups.length === 2) {
            intermediateResolved();
            await intermediateResolutionGate;
          }
        }
        return payer;
      }

      async mergeToIntermediate(): Promise<void> {
        if (this.mergedToIntermediate) {
          return;
        }
        this.mergedToIntermediate = true;
        await this.deleteAccount(sourceId);
        await this.setNostrKeyIfAbsent(intermediateId, {
          pubkey: fixture.pubkey,
          ciphertext: new Uint8Array(8),
          kekId: 1,
          custody: 'custodial',
        });
      }

      async mergeToSurvivor(): Promise<void> {
        if (this.mergedToSurvivor) {
          return;
        }
        this.mergedToSurvivor = true;
        await this.deleteAccount(intermediateId);
        await this.setNostrKeyIfAbsent(survivorId, {
          pubkey: fixture.pubkey,
          ciphertext: new Uint8Array(8),
          kekId: 1,
          custody: 'custodial',
        });
      }
    }
    const auth = new MergeDuringSettlementAuthStore();
    class MergeBeforePayerLockStore extends InMemoryMessageStore {
      readonly settlementOrder: string[] = [];

      override async withAccountLocks<T>(
        accountIds: readonly string[],
        run: (store: MessageStore) => Promise<T>,
      ): Promise<T> {
        this.settlementOrder.push(`account:${accountIds.join(',')}`);
        if (accountIds[0] === sourceId) {
          await auth.mergeToIntermediate();
        }
        return super.withAccountLocks(accountIds, run);
      }

      completeConcurrentMerge(): Promise<void> {
        return super.withAccountLocks([intermediateId], () => auth.mergeToSurvivor());
      }

      override withMessageLock<T>(
        messageId: string,
        run: (store: MessageStore) => Promise<T>,
      ): Promise<T> {
        if (messageId === 'm-member-merge-before-insert') {
          this.settlementOrder.push('message');
        }
        return super.withMessageLock(messageId, run);
      }

      override recordZapReceipt(
        ...args: Parameters<InMemoryMessageStore['recordZapReceipt']>
      ): ReturnType<InMemoryMessageStore['recordZapReceipt']> {
        if (args[0] === fixture.receipt.id) {
          this.settlementOrder.push('receipt');
        }
        return super.recordZapReceipt(...args);
      }
    }
    const store = new MergeBeforePayerLockStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-member-merge-parent',
      lightningAddress: 'member-merge-parent@example.com',
      messageId: 'm-member-merge-before-insert',
      repayable: true,
    });
    for (const [id, name, createdAt] of [
      [sourceId, 'Source', 2],
      [intermediateId, 'Intermediate', 3],
      [survivorId, 'Survivor', 4],
    ] as const) {
      await auth.createAccount({
        id,
        linkingKey: null,
        role: 'basis',
        name,
        location: null,
        forumLawsDismissed: false,
        viewKey: viewKeyFor(id),
        createdAt,
        rulesAgreedAt: null,
      });
    }
    await auth.setNostrKeyIfAbsent(sourceId, {
      pubkey: fixture.pubkey,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    mockedDecode.mockReturnValue({ paymentHash: '67'.repeat(32), amountMsat: 21_000 });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];

    const indexing = ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    await intermediateResolvedGate;
    await store.completeConcurrentMerge();
    resumeIntermediateResolution();
    await indexing;

    expect(auth.payerLookups).toEqual([sourceId, intermediateId, survivorId, survivorId]);
    expect(store.settlementOrder).toEqual([
      `account:${sourceId}`,
      `account:${intermediateId}`,
      `account:${survivorId}`,
      'message',
      'receipt',
    ]);
    expect(await store.getZapReceiptGift(fixture.receipt.id)).toMatchObject({
      payerAccountId: survivorId,
    });
    expect(await store.listCreditPayers(parentId)).toEqual([
      expect.objectContaining({ accountId: survivorId, sats: 21 }),
    ]);
    expect((await store.listReplies(parentId))[0]?.accountId).toBe(survivorId);
  });

  it('records no receipt when invoice-less payer lock restarts reach the limit', async () => {
    const payerIds = [
      'payer-zap-restart-a',
      'payer-zap-restart-b',
      'payer-zap-restart-c',
      'payer-zap-restart-d',
    ] as const;
    const fixture = externalZapFixture({
      receiptId: 'r-member-restart-limit',
      bolt11: 'lnbc-member-restart-limit',
    });
    class AlwaysMergedAuthStore extends InMemoryAuthStore {
      readonly payerLookups: string[] = [];

      override async getAccountByPubkey(pubkey: string): Promise<Account | undefined> {
        const payer = await super.getAccountByPubkey(pubkey);
        if (pubkey === fixture.pubkey) {
          this.payerLookups.push(payer?.id ?? 'missing');
        }
        return payer;
      }

      async mergeFrom(accountId: string): Promise<void> {
        const survivorBySource: Record<string, string> = {
          [payerIds[0]]: payerIds[1],
          [payerIds[1]]: payerIds[2],
          [payerIds[2]]: payerIds[3],
        };
        const survivorId = survivorBySource[accountId]!;
        await this.deleteAccount(accountId);
        await this.setNostrKeyIfAbsent(survivorId, {
          pubkey: fixture.pubkey,
          ciphertext: new Uint8Array(8),
          kekId: 1,
          custody: 'custodial',
        });
      }
    }
    const auth = new AlwaysMergedAuthStore();
    class RestartLimitStore extends InMemoryMessageStore {
      readonly settlementOrder: string[] = [];

      override async withAccountLocks<T>(
        accountIds: readonly string[],
        run: (store: MessageStore) => Promise<T>,
      ): Promise<T> {
        const accountId = accountIds[0]!;
        this.settlementOrder.push(`account:${accountId}`);
        await auth.mergeFrom(accountId);
        return super.withAccountLocks(accountIds, run);
      }

      override withMessageLock<T>(
        messageId: string,
        run: (store: MessageStore) => Promise<T>,
      ): Promise<T> {
        this.settlementOrder.push(`message:${messageId}`);
        return super.withMessageLock(messageId, run);
      }
    }
    const store = new RestartLimitStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-member-restart-limit-parent',
      lightningAddress: 'member-restart-limit-parent@example.com',
      messageId: 'm-member-restart-limit',
      repayable: true,
    });
    for (const [createdAt, id] of payerIds.entries()) {
      await auth.createAccount({
        id,
        linkingKey: null,
        role: 'basis',
        name: id,
        location: null,
        forumLawsDismissed: false,
        viewKey: viewKeyFor(id),
        createdAt: createdAt + 2,
        rulesAgreedAt: null,
      });
    }
    await auth.setNostrKeyIfAbsent(payerIds[0], {
      pubkey: fixture.pubkey,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    mockedDecode.mockReturnValue({ paymentHash: '69'.repeat(32), amountMsat: 21_000 });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(auth.payerLookups).toEqual(payerIds);
    expect(store.settlementOrder).toEqual(payerIds.slice(0, 3).map((id) => `account:${id}`));
    expect(await store.getZapReceiptGift(fixture.receipt.id)).toBeUndefined();
    expect((await store.getById(parentId))?.sats).toBe(0);
    expect(await store.listZapIngests(10)).toEqual([
      expect.objectContaining({
        receiptId: fixture.receipt.id,
        outcome: 'rejected',
        reason: 'error',
      }),
    ]);
  });

  it('does not retain an invoice-less payer mapping that vanished under its account lock', async () => {
    const payerId = 'payer-zap-vanished-under-lock';
    const fixture = externalZapFixture({
      receiptId: 'r-member-vanished-under-lock',
      bolt11: 'lnbc-member-vanished-under-lock',
    });
    const auth = new InMemoryAuthStore();
    class DeleteBeforePayerLockStore extends InMemoryMessageStore {
      override async withAccountLocks<T>(
        accountIds: readonly string[],
        run: (store: MessageStore) => Promise<T>,
      ): Promise<T> {
        expect(accountIds).toEqual([payerId]);
        await auth.deleteAccount(payerId);
        return super.withAccountLocks(accountIds, run);
      }
    }
    const store = new DeleteBeforePayerLockStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-member-vanished-parent',
      lightningAddress: 'member-vanished-parent@example.com',
      messageId: 'm-member-vanished-under-lock',
      repayable: true,
    });
    await auth.createAccount({
      id: payerId,
      linkingKey: null,
      role: 'basis',
      name: 'Vanishing payer',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor(payerId),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await auth.setNostrKeyIfAbsent(payerId, {
      pubkey: fixture.pubkey,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    mockedDecode.mockReturnValue({ paymentHash: '68'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue(null);
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(await store.getZapReceiptGift(fixture.receipt.id)).toMatchObject({
      payerAccountId: null,
      payerPubkey: null,
    });
  });

  it('keeps parent sats when gift-reply create throws', async () => {
    class BoomStore extends InMemoryMessageStore {
      override create(
        ...args: Parameters<InMemoryMessageStore['create']>
      ): ReturnType<InMemoryMessageStore['create']> {
        if (args[0].parentId !== null) {
          return Promise.reject(new Error('create boom'));
        }
        return super.create(...args);
      }
    }
    const store = new BoomStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-boom-parent',
      lightningAddress: 'zap-boom-parent@example.com',
      messageId: 'm-boom-parent',
    });
    await auth.createAccount({
      id: 'payer-boom',
      linkingKey: null,
      role: 'basis',
      name: 'Bo',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-boom'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-boom',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-boom',
      authorAccountId: 'acc-boom-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 21 },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-boom',
      paymentHash: '77'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-boom',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-boom'],
          ['description', 'not-json'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '77'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listReplies(parentId)).toEqual([]);
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toHaveLength(1);
  });

  it('skips retry when the parent is gone or the payer is missing', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-skip-parent',
      lightningAddress: 'zap-skip-parent@example.com',
      messageId: 'm-skip-parent',
    });
    await store.recordZapReceipt('r-skip-deleted', parentId, 3, null);
    await store.updateZapReceiptGift('r-skip-deleted', { payerAccountId: 'ghost' });
    await store.markDeleted(parentId, new Date(1), 'acc-skip-parent');
    await store.create({
      id: 'm-skip-live',
      accountId: 'acc-skip-parent',
      name: 'Ada',
      text: 'live',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: `${'01'.repeat(32)}`,
    });
    await store.recordZapReceipt('r-skip-ghost', 'm-skip-live', 3, null);
    await store.updateZapReceiptGift('r-skip-ghost', { payerAccountId: 'ghost' });
    await auth.createAccount({
      id: 'payer-no-inv',
      linkingKey: null,
      role: 'basis',
      name: null,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-no-inv'),
      createdAt: 3,
      rulesAgreedAt: null,
    });
    await store.recordZapReceipt('r-no-inv', 'm-skip-live', 2, null);
    await store.updateZapReceiptGift('r-no-inv', { payerAccountId: 'payer-no-inv' });
    class RetryBoomStore extends InMemoryMessageStore {
      override create(
        ...args: Parameters<InMemoryMessageStore['create']>
      ): ReturnType<InMemoryMessageStore['create']> {
        if (args[0].id !== 'm-skip-live' && args[0].parentId === 'm-skip-live') {
          return Promise.reject(new Error('retry boom'));
        }
        return super.create(...args);
      }
    }
    const boomStore = new RetryBoomStore();
    await boomStore.create((await store.getById('m-skip-live'))!);
    await boomStore.recordZapReceipt('r-no-inv', 'm-skip-live', 2, null);
    await boomStore.updateZapReceiptGift('r-no-inv', { payerAccountId: 'payer-no-inv' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store: boomStore,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    warn.mockRestore();
    await ingest({
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: [],
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
      notificationStore: new InMemoryNotificationStore(),
      pushStore: new InMemoryPushStore(),
    });
    const skipped = await store.listReplies('m-skip-live');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.accountId).toBe('payer-no-inv');
    expect(skipped[0]?.text).toBe('');
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([]);
    expect((await store.getZapReceiptGift('r-skip-deleted'))?.payerAccountId).toBeNull();
    expect((await store.getZapReceiptGift('r-skip-ghost'))?.payerAccountId).toBeNull();
  });

  it('ignores an unverified or non-9734 description tag', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-bad-desc',
      lightningAddress: 'zap-bad-desc@example.com',
      messageId: 'm-bad-desc',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-bad-desc',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-bad-desc'],
          ['description', JSON.stringify({ kind: 1, pubkey: 'aa'.repeat(32), content: 'nope' })],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '88'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('ignores a 9734 description without id/sig or with a bad signature', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-bad-sig',
      lightningAddress: 'zap-bad-sig@example.com',
      messageId: 'm-bad-sig',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-no-sig',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-no-sig'],
          ['description', JSON.stringify({ kind: 9734, pubkey: 'aa'.repeat(32), content: 'x' })],
        ],
      },
      {
        id: 'r-bad-sig',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-bad-sig'],
          [
            'description',
            JSON.stringify({
              kind: 9734,
              pubkey: 'aa'.repeat(32),
              id: 'ff'.repeat(32),
              sig: 'ee'.repeat(32),
              created_at: 1,
              tags: [],
              content: 'x',
            }),
          ],
        ],
      },
    ];
    // One payment hash per invoice: the payment claim dedupes receipts that share a hash.
    mockedDecode.mockImplementation((pr) => ({
      paymentHash: createHash('sha256').update(pr).digest('hex'),
      amountMsat: 21_000,
    }));
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(42);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('ignores empty, non-json, and non-object description tags', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-desc-parse',
      lightningAddress: 'zap-desc-parse@example.com',
      messageId: 'm-desc-parse',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-empty-desc',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-empty-desc'],
          ['description', ''],
        ],
      },
      {
        id: 'r-not-json',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-not-json'],
          ['description', 'not-json'],
        ],
      },
      {
        id: 'r-json-null',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-json-null'],
          ['description', 'null'],
        ],
      },
      {
        id: 'r-json-num',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-json-num'],
          ['description', '1'],
        ],
      },
      {
        id: 'r-overlong',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-overlong'],
          [
            'description',
            JSON.stringify(
              finalizeEvent(
                {
                  kind: 9734,
                  content: 'A'.repeat(MESSAGE_MAX_LENGTH + 1),
                  created_at: 1_700_000_000,
                  tags: [['p', 'aa'.repeat(32)]],
                },
                generateSecretKey(),
              ),
            ),
          ],
        ],
      },
    ];
    // One payment hash per invoice: the payment claim dedupes receipts that share a hash.
    mockedDecode.mockImplementation((pr) => ({
      paymentHash: createHash('sha256').update(pr).digest('hex'),
      amountMsat: 21_000,
    }));
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(105);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('matches an ok invoice by pr when the payment hash differs', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-pr-parent',
      lightningAddress: 'zap-pr-parent@example.com',
      messageId: 'm-pr-parent',
    });
    await auth.createAccount({
      id: 'payer-pr',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-pr'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-pr',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-pr',
      authorAccountId: 'acc-pr-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'via pr' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pr-match',
      paymentHash: '00'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pr',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pr-match'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'bb'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe('via pr');
  });

  it('logs notify failure without dropping the gift reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-notify-parent',
      lightningAddress: 'zap-notify-parent@example.com',
      messageId: 'm-notify-parent',
    });
    await auth.createAccount({
      id: 'payer-notify',
      linkingKey: null,
      role: 'basis',
      name: 'Ned',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-notify'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-notify',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-notify',
      authorAccountId: 'acc-notify-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'A'.repeat(MESSAGE_MAX_LENGTH + 1) },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-notify',
      paymentHash: 'cc'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const notifications = new InMemoryNotificationStore();
    notifications.create = async () => {
      throw new Error('notify boom');
    };
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/notify-boom',
      accountId: 'acc-notify-parent',
      p256dh: 'p',
      auth: 'a',
      createdAt: new Date(1),
      sessionToken: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-notify',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-notify'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'cc'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
      pushStore,
    });
    warn.mockRestore();
    expect(await store.listReplies(parentId)).toHaveLength(1);
  });

  it('freezes a PR-only invoice payer and pinned cents before gift-reply repair', async () => {
    // Close the credit at the first read that finds the stored receipt, i.e. the
    // gift-reply repair read. Earlier reads (payer resolution, the collecting-credit
    // check under the message lock) happen before the receipt is stored.
    class CloseBeforeGiftRepairStore extends InMemoryMessageStore {
      closed = false;
      frozenPayers:
        Awaited<ReturnType<InMemoryMessageStore['previewCreditPayerSnapshot']>> | undefined;

      override async getZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['getZapReceiptGift']>
      ): Promise<ZapReceiptGiftState | undefined> {
        const gift = await super.getZapReceiptGift(...args);
        if (args[0] === 'r-known-payer-close' && gift !== undefined) {
          if (!this.closed) {
            this.closed = true;
            const closedAt = new Date('2100-01-01T00:00:00.000Z');
            await this.closeCredit('m-known-payer-close', closedAt);
            this.frozenPayers = await this.previewCreditPayerSnapshot(
              'm-known-payer-close',
              'USD',
              closedAt,
            );
          }
        }
        return gift;
      }
    }
    const store = new CloseBeforeGiftRepairStore();
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: 'acc-known-payer-close',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'known-payer-close',
      walletRequired: true,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('acc-known-payer-close'),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await verifyWallet(auth, 'acc-known-payer-close', 'known-payer-close');
    await auth.createAccount({
      id: 'payer-known-payer-close',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-known-payer-close'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.create({
      id: 'm-known-payer-close',
      accountId: 'acc-known-payer-close',
      name: 'Ada',
      text: 'loan',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: NOTE_EVENT_ID,
      goalSats: 100,
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: null,
      goalCurrency: 'USD',
      goalAmount: '1.00',
    });
    await store.recordInvoiceAttempt({
      id: 'inv-known-payer-close',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      messageId: 'm-known-payer-close',
      payerAccountId: 'payer-known-payer-close',
      authorAccountId: 'acc-known-payer-close',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'known giver' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-known-payer-close',
      paymentHash: null,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: true,
      fiatSpotChecked: true,
      amountUsd: '0.21',
      amountChf: null,
      amountEur: null,
      amountPhp: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-known-payer-close',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-known-payer-close'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'cd'.repeat(32), amountMsat: 21_000 });

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-11-12T12:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(store.frozenPayers).toEqual([
      { accountId: 'payer-known-payer-close', sats: 21, units: 21n },
    ]);
    expect(await store.listCreditPayers('m-known-payer-close')).toEqual([
      {
        accountId: 'payer-known-payer-close',
        sats: 21,
        usd: '0.21',
        chf: null,
        eur: null,
        php: null,
      },
    ]);
  });

  it('aborts when the PR invoice found before locking no longer validates', async () => {
    class RepricedPrStore extends InMemoryMessageStore {
      prReads = 0;

      override async findOkInvoiceByPr(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPr']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPr(...args);
        this.prReads += 1;
        return found === undefined || this.prReads === 1
          ? found
          : { ...found, amountSats: found.amountSats + 1 };
      }
    }
    const store = new RepricedPrStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-pr-repriced',
      lightningAddress: 'zap-pr-repriced@example.com',
      messageId: 'm-pr-repriced',
    });
    await store.recordInvoiceAttempt({
      id: 'inv-pr-repriced',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-pr-repriced',
      authorAccountId: 'acc-pr-repriced',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pr-repriced',
      paymentHash: null,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: true,
      amountUsd: '0.21',
    });
    const paymentHash = 'cf'.repeat(32);
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pr-repriced',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pr-repriced'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-11-12T12:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(store.prReads).toBe(2);
    expect(await store.getZapReceiptGift('r-pr-repriced')).toBeUndefined();
    expect(await store.zapPaymentReceiptId(paymentHash)).toBeUndefined();
    expect((await store.getById(parentId))?.sats).toBe(0);
    expect(await store.listZapIngests(1)).toEqual([
      expect.objectContaining({
        receiptId: 'r-pr-repriced',
        outcome: 'rejected',
        reason: 'invoice',
      }),
    ]);
  });

  it('freezes an unpinned invoice gift at its settlement-time fiat value on early close', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: 'acc-unpinned-close',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'unpinned-close',
      walletRequired: true,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('acc-unpinned-close'),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await verifyWallet(auth, 'acc-unpinned-close', 'unpinned-close');
    await auth.createAccount({
      id: 'payer-unpinned-close',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-unpinned-close'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.create({
      id: 'm-unpinned-close',
      accountId: 'acc-unpinned-close',
      name: 'Ada',
      text: 'loan',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: NOTE_EVENT_ID,
      goalSats: 100,
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: null,
      goalCurrency: 'USD',
      goalAmount: '1.00',
    });
    await store.recordInvoiceAttempt({
      id: 'inv-unpinned-close',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      messageId: 'm-unpinned-close',
      payerAccountId: 'payer-unpinned-close',
      authorAccountId: 'acc-unpinned-close',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'normal gift' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-unpinned-close',
      paymentHash: 'ce'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: false,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-unpinned-close',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-unpinned-close'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ce'.repeat(32), amountMsat: 21_000 });
    const fetchImpl: FetchFn = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('coinbase.com')) {
        return new Response(JSON.stringify({ data: { amount: '1000000.00' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return lnurlFetch(PROVIDER_PUBKEY)(input, init);
    };

    // An unpinned invoice to a collecting fiat credit is priced at the fresh
    // stored spot, not at the Coinbase snapshot of the settlement.
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-11-12T12:00:00.000Z'),
      fetchImpl,
      fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '1000000' }),
    });
    await expect(
      store.closeCredit('m-unpinned-close', new Date('2100-01-01T00:00:00.000Z')),
    ).resolves.toMatchObject({ fundedAt: expect.any(Date), closedAt: expect.any(Date) });

    expect(await store.previewCreditPayerSnapshot('m-unpinned-close', 'USD', 'closed')).toEqual([
      { accountId: 'payer-unpinned-close', sats: 21, units: 21n },
    ]);
    expect(await store.listCreditPayers('m-unpinned-close')).toEqual([
      {
        accountId: 'payer-unpinned-close',
        sats: 21,
        usd: '0.21',
        chf: null,
        eur: null,
        php: null,
      },
    ]);
  });

  it('does not fund a fiat credit from the amounts of an unpinned ok row (legacy or defensive)', async () => {
    // POST /messages/:id/invoice no longer mints an ok row with unpinned
    // amounts: unchecked amounts are refused. An ok row minted before that,
    // built here by hand, must still not count its amounts as a snapshot, so
    // a 1-sat gift carrying PHP 999999.00 adds no PHP and leaves the loan open.
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: 'acc-unchecked-pin',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'unchecked-pin',
      walletRequired: true,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('acc-unchecked-pin'),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await verifyWallet(auth, 'acc-unchecked-pin', 'unchecked-pin');
    await auth.createAccount({
      id: 'payer-unchecked-pin',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-unchecked-pin'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.create({
      id: 'm-unchecked-pin',
      accountId: 'acc-unchecked-pin',
      name: 'Ada',
      text: 'loan',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: NOTE_EVENT_ID,
      goalSats: 100,
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: null,
      goalCurrency: 'PHP',
      goalAmount: '100.00',
    });
    await store.recordInvoiceAttempt({
      id: 'inv-unchecked-pin',
      createdAt: new Date('2026-11-12T00:00:00.000Z'),
      messageId: 'm-unchecked-pin',
      payerAccountId: 'payer-unchecked-pin',
      authorAccountId: 'acc-unchecked-pin',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'claimed gift' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-unchecked-pin',
      paymentHash: 'c7'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: false,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: '999999.00',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-unchecked-pin',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-unchecked-pin'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c7'.repeat(32), amountMsat: 1_000 });
    const fetchImpl: FetchFn = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('coinbase.com')) {
        return new Response(JSON.stringify({ data: { amount: '1000000.00' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return lnurlFetch(PROVIDER_PUBKEY)(input, init);
    };

    // Without a fresh stored spot the gift is not stored yet, and its hash stays free.
    const ingestAt = (fxSpot: Pick<FxSpotStore, 'latest'>): Promise<void> =>
      ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-11-12T12:00:00.000Z'),
        fetchImpl,
        fxSpot,
      });
    await ingestAt(storedSpot(STALE_SPOT_AS_OF, { PHP: '5600000' }));
    expect((await store.getById('m-unchecked-pin'))?.sats).toBe(0);
    expect(await store.zapPaymentReceiptId('c7'.repeat(32))).toBeUndefined();
    expect(await rejectionOf(store, 'r-unchecked-pin')).toBe('spot_unavailable');

    // The next ingest pass with a fresh spot stores it at the spot value of
    // its one sat (5.6 PHP cents, rounded down), never the 999999.00 claimed.
    await ingestAt(storedSpot(FRESH_SPOT_AS_OF, { PHP: '5600000' }));
    const loan = await store.getById('m-unchecked-pin');
    expect(loan?.sats).toBe(1);
    expect(loan?.amountPhp).toBe('0.05');
    expect(loan?.goalFundedAt).toBeNull();
  });

  it('credits a heart receipt to repayable debt, skips gift-reply and notifyZap, and notifies the author', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-parent',
      lightningAddress: 'zap-heart-parent@example.com',
      messageId: 'm-heart-parent',
      repayable: true,
    });
    await auth.createAccount({
      id: 'payer-heart',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await auth.createAccount({
      id: 'bystander-heart',
      linkingKey: null,
      role: 'basis',
      name: 'Sam',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('bystander-heart'),
      createdAt: 3,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart',
      authorAccountId: 'acc-heart-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart',
      paymentHash: 'dd'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'dd'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listCreditPayers(parentId)).toEqual([
      {
        accountId: 'payer-heart',
        sats: 21,
        usd: null,
        chf: null,
        eur: null,
        php: null,
      },
    ]);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([]);
    const forAuthor = await notifications.listByRecipient('acc-heart-parent', 10);
    expect(forAuthor).toHaveLength(1);
    expect(forAuthor[0]?.type).toBe('heart');
    expect(forAuthor[0]?.text).toBe('21');
    expect(forAuthor[0]?.actorAccountId).toBe('payer-heart');
    expect(await notifications.listByRecipient('bystander-heart', 10)).toEqual([]);
    expect(await notifications.listByRecipient('payer-heart', 10)).toEqual([]);
  });

  it('notifies a heart with the survivor read after the message lock', async () => {
    class MergedPayerStore extends InMemoryMessageStore {
      merged = false;

      override async withMessageLock<T>(
        messageId: string,
        run: (store: MessageStore) => Promise<T>,
      ): Promise<T> {
        return super.withMessageLock(messageId, async (lockedStore) => {
          this.merged = true;
          return run(lockedStore);
        });
      }

      override async findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): Promise<MessageInvoiceAttempt | undefined> {
        const found = await super.findOkInvoiceByPaymentHash(...args);
        return found === undefined
          ? undefined
          : { ...found, payerAccountId: this.merged ? 'heart-survivor' : 'heart-source' };
      }
    }
    const store = new MergedPayerStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'heart-merge-author',
      lightningAddress: 'heart-merge@example.com',
      messageId: 'heart-merge-message',
    });
    await auth.createAccount({
      id: 'heart-survivor',
      linkingKey: null,
      role: 'basis',
      name: 'Survivor',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('heart-survivor'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const paymentHash = 'd1'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'heart-merge-invoice',
      createdAt: new Date('2026-11-13T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'heart-source',
      authorAccountId: 'heart-merge-author',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-merge',
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'heart-merge-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-merge'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });

    expect(await store.getZapReceiptGift('heart-merge-receipt')).toMatchObject({
      payerAccountId: 'heart-survivor',
    });
    expect(await notifications.listByRecipient('heart-merge-author', 10)).toEqual([
      expect.objectContaining({
        type: 'heart',
        actorAccountId: 'heart-survivor',
        name: 'Survivor',
      }),
    ]);
  });

  it('uses a heart found only by the locked invoice reread for every later effect', async () => {
    class LockedHeartStore extends InMemoryMessageStore {
      inMessageLock = false;
      prelockLookups = 0;
      lockedLookups = 0;

      override async withMessageLock<T>(
        messageId: string,
        run: (store: MessageStore) => Promise<T>,
      ): Promise<T> {
        return super.withMessageLock(messageId, async (lockedStore) => {
          this.inMessageLock = true;
          try {
            return await run(lockedStore);
          } finally {
            this.inMessageLock = false;
          }
        });
      }

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        if (!this.inMessageLock) {
          this.prelockLookups += 1;
          return Promise.reject(new Error('pre-lock invoice lookup failed'));
        }
        this.lockedLookups += 1;
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new LockedHeartStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'locked-heart-author',
      lightningAddress: 'locked-heart@example.com',
      messageId: 'locked-heart-message',
    });
    await auth.createAccount({
      id: 'locked-heart-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('locked-heart-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const paymentHash = 'd2'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'locked-heart-invoice',
      createdAt: new Date('2026-11-13T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'locked-heart-payer',
      authorAccountId: 'locked-heart-author',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-locked-heart',
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'locked-heart-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-locked-heart'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });

    expect(store.prelockLookups).toBeGreaterThan(0);
    expect(store.lockedLookups).toBe(1);
    expect(await notifications.listByRecipient('locked-heart-author', 10)).toEqual([
      expect.objectContaining({
        type: 'heart',
        actorAccountId: 'locked-heart-payer',
      }),
    ]);
    expect(await store.listReplies(parentId)).toEqual([]);
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([]);
  });

  it('credits a heart when notifyHearts is false and does not notify', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-off',
      lightningAddress: 'zap-heart-off@example.com',
      messageId: 'm-heart-off',
    });
    const author = await auth.getAccount('acc-heart-off');
    expect(author).toBeDefined();
    if (author === undefined) {
      throw new Error('expected author');
    }
    await auth.updateAccount({ ...author, notifyHearts: false });
    await auth.createAccount({
      id: 'payer-heart-off',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-off'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-off',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-off',
      authorAccountId: 'acc-heart-off',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-off',
      paymentHash: 'ee'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-off',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-off'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ee'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    expect(await notifications.listByRecipient('acc-heart-off', 10)).toEqual([]);
  });

  it('skips gift-reply on a second ingest of an already indexed heart receipt', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-retry',
      lightningAddress: 'zap-heart-retry@example.com',
      messageId: 'm-heart-retry',
    });
    await auth.createAccount({
      id: 'payer-heart-retry',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-retry'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-retry',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-retry',
      authorAccountId: 'acc-heart-retry',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-retry',
      paymentHash: 'c0'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/heart-retry',
      accountId: 'acc-heart-retry',
      p256dh: 'p',
      auth: 'a',
      createdAt: new Date(1),
      sessionToken: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-retry',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-retry'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c0'.repeat(32), amountMsat: 1000 });
    const ingestArgs = {
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
      pushStore,
    };
    await ingest(ingestArgs);
    await ingest(ingestArgs);
    expect(await store.listIndexedZapIngests()).toHaveLength(1);
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    const forAuthor = await notifications.listByRecipient('acc-heart-retry', 10);
    expect(forAuthor).toHaveLength(1);
    expect(forAuthor[0]?.type).toBe('heart');
  });

  it('returns before a gift-reply when the retry heart lookup succeeds', async () => {
    class HeartLookupStore extends InMemoryMessageStore {
      armed = false;
      lookups = 0;

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        this.lookups += 1;
        if (this.armed && this.lookups === 2) {
          return Promise.reject(new Error('heart lookup boom'));
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new HeartLookupStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-lookup',
      lightningAddress: 'zap-heart-lookup@example.com',
      messageId: 'm-heart-lookup',
    });
    await auth.createAccount({
      id: 'payer-heart-lookup',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-lookup'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-lookup',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-lookup',
      authorAccountId: 'acc-heart-lookup',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-lookup',
      paymentHash: 'c1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-lookup',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-lookup'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c1'.repeat(32), amountMsat: 1000 });
    const ingestArgs = {
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    };
    await ingest(ingestArgs);
    await store.updateZapReceiptGift('r-heart-lookup', { payerAccountId: null });
    store.armed = true;
    store.lookups = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest(ingestArgs);
    const events = loggedEvents(warn);
    warn.mockRestore();
    expect(store.lookups).toBe(3);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listIndexedZapIngests()).toHaveLength(1);
    expect(events.some((event) => event['event'] === 'nostr.zap.rejected')).toBe(false);
  });

  it('returns before resolving a gift-reply when the later heart lookup succeeds', async () => {
    class LaterHeartLookupStore extends InMemoryMessageStore {
      armed = false;
      lookups = 0;

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        this.lookups += 1;
        if (this.armed && this.lookups === 2) {
          return Promise.resolve(undefined);
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new LaterHeartLookupStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-later-heart-lookup',
      lightningAddress: 'zap-later-heart-lookup@example.com',
      messageId: 'm-later-heart-lookup',
    });
    await auth.createAccount({
      id: 'payer-later-heart-lookup',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-later-heart-lookup'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-later-heart-lookup',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-later-heart-lookup',
      authorAccountId: 'acc-later-heart-lookup',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-later-heart-lookup',
      paymentHash: 'c2'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-later-heart-lookup',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-later-heart-lookup'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c2'.repeat(32), amountMsat: 1000 });
    const ingestArgs = {
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    };
    await ingest(ingestArgs);
    await store.updateZapReceiptGift('r-later-heart-lookup', { payerAccountId: null });
    store.armed = true;
    store.lookups = 0;
    await ingest(ingestArgs);
    expect(store.lookups).toBe(3);
    expect(await store.getZapReceiptGift('r-later-heart-lookup')).toMatchObject({
      payerAccountId: null,
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
    });
    expect(await store.listReplies(parentId)).toHaveLength(0);
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listIndexedZapIngests()).toHaveLength(1);
  });

  it('notifies a heart when the notice lookup rejects once and the retry resolves the stored heart invoice', async () => {
    class HeartNoticeRetryStore extends InMemoryMessageStore {
      lookups = 0;

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        this.lookups += 1;
        if (this.lookups === 3) {
          return Promise.reject(new Error('heart lookup boom'));
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new HeartNoticeRetryStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-notice-retry',
      lightningAddress: 'zap-heart-notice-retry@example.com',
      messageId: 'm-heart-notice-retry',
    });
    await auth.createAccount({
      id: 'payer-heart-notice-retry',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-notice-retry'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-notice-retry',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-notice-retry',
      authorAccountId: 'acc-heart-notice-retry',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-notice-retry',
      paymentHash: 'e1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-notice-retry',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-notice-retry'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'e1'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    const forAuthor = await notifications.listByRecipient('acc-heart-notice-retry', 10);
    expect(forAuthor).toHaveLength(1);
    expect(forAuthor[0]?.type).toBe('heart');
  });

  it('keeps a repayable heart payer when both initial invoice lookups reject', async () => {
    class HeartNoticeFailStore extends InMemoryMessageStore {
      lookups = 0;

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        this.lookups += 1;
        if (this.lookups === 3 || this.lookups === 4) {
          return Promise.reject(new Error('heart lookup boom'));
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new HeartNoticeFailStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-notice-fail',
      lightningAddress: 'zap-heart-notice-fail@example.com',
      messageId: 'm-heart-notice-fail',
      repayable: true,
    });
    await auth.createAccount({
      id: 'payer-heart-notice-fail',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-notice-fail'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-notice-fail',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-notice-fail',
      authorAccountId: 'acc-heart-notice-fail',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-notice-fail',
      paymentHash: 'e2'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-notice-fail',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-notice-fail'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'e2'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listCreditPayers(parentId)).toEqual([
      {
        accountId: 'payer-heart-notice-fail',
        sats: 1,
        usd: null,
        chf: null,
        eur: null,
        php: null,
      },
    ]);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    const forAuthor = await notifications.listByRecipient('acc-heart-notice-fail', 10);
    expect(forAuthor.map((row) => row.type)).toEqual(['heart']);
    expect(store.lookups).toBe(6);
  });

  it('keeps notifyZap and the gift-reply for a normal gift when both notice lookups reject', async () => {
    class GiftNoticeFailStore extends InMemoryMessageStore {
      lookups = 0;

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        this.lookups += 1;
        if (this.lookups === 3 || this.lookups === 4) {
          return Promise.reject(new Error('heart lookup boom'));
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new GiftNoticeFailStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-gift-notice-fail',
      lightningAddress: 'zap-gift-notice-fail@example.com',
      messageId: 'm-gift-notice-fail',
    });
    await auth.createAccount({
      id: 'payer-gift-notice-fail',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-gift-notice-fail'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-gift-notice-fail',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-gift-notice-fail',
      authorAccountId: 'acc-gift-notice-fail',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-gift-notice-fail',
      paymentHash: 'e3'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-gift-notice-fail',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-gift-notice-fail'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'e3'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listReplies(parentId)).toHaveLength(1);
    const forAuthor = await notifications.listByRecipient('acc-gift-notice-fail', 10);
    expect(forAuthor.map((row) => row.type)).toEqual(['zap']);
    expect(store.lookups).toBe(7);
  });

  it('settles a heart invoice with notifyHeart and skips the gift-reply', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const paymentHash = 'c2'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      heart: true,
      amountSats: 21,
      zapRequest: { content: 'heart' },
    });
    const notifications = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/heart-settle',
      accountId: 'manual-author',
      p256dh: 'p',
      auth: 'a',
      createdAt: new Date(1),
      sessionToken: null,
    });
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1,
      paymentHash,
      note: 'heart settle',
      notificationStore: notifications,
      pushStore,
      fiatRates: new InMemoryFiatStore(),
    });
    expect(result.ok).toBe(true);
    expect((await store.getById('manual-message'))?.sats).toBe(21);
    expect(await store.listReplies('manual-message')).toHaveLength(0);
    const forAuthor = await notifications.listByRecipient('manual-author', 10);
    expect(forAuthor).toHaveLength(1);
    expect(forAuthor[0]?.type).toBe('heart');
    expect(forAuthor[0]?.name).toBe('Ada');
    expect(forAuthor[0]?.text).toBe('21');
    expect(await notifications.listByRecipient('manual-payer', 10)).toEqual([]);
    const claimed = await pushStore.claimPending(10, 1, 60_000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.accountId).toBe('manual-author');
    expect(JSON.parse(claimed[0]?.payload ?? '{}')).toMatchObject({
      body: 'Sent you a heart.',
    });
  });

  it('settles a heart when payer lookup throws and does not reject', async () => {
    class ThrowingPayerAuthStore extends InMemoryAuthStore {
      override getAccount(id: string): Promise<Account | undefined> {
        if (id === 'manual-payer') {
          return Promise.reject(new Error('payer lookup boom'));
        }
        return super.getAccount(id);
      }
    }
    const store = new InMemoryMessageStore();
    const auth = new ThrowingPayerAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    const paymentHash = 'c3'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      heart: true,
      amountSats: 1,
      zapRequest: { content: 'heart' },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1,
      paymentHash,
      note: 'heart settle',
      fiatRates: new InMemoryFiatStore(),
    });
    const events = loggedEvents(warn);
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect((await store.getById('manual-message'))?.sats).toBe(1);
    expect(await store.listReplies('manual-message')).toHaveLength(0);
    expect(events.some((event) => event['event'] === 'nostr.zap.gift_reply.failed')).toBe(true);
  });

  it('settles a heart with payer name Someone when the payer name is null', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const paymentHash = 'c4'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      heart: true,
      amountSats: 1,
      zapRequest: { content: 'heart' },
    });
    const notifications = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1,
      paymentHash,
      note: 'heart settle',
      notificationStore: notifications,
      pushStore,
      fiatRates: new InMemoryFiatStore(),
    });
    expect(result.ok).toBe(true);
    expect((await notifications.listByRecipient('manual-author', 10))[0]?.name).toBe('Someone');
  });

  it('keeps a heart settle successful when notifyHeart rejects', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const paymentHash = 'c5'.repeat(32);
    await seedManualInvoice(store, paymentHash, {
      heart: true,
      amountSats: 1,
      zapRequest: { content: 'heart' },
    });
    const notifications = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    notifications.create = async () => {
      throw new Error('notify boom');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store,
      auth,
      now: () => 1,
      paymentHash,
      note: 'heart settle',
      notificationStore: notifications,
      pushStore,
      fiatRates: new InMemoryFiatStore(),
    });
    const events = loggedEvents(warn);
    warn.mockRestore();
    expect(result.ok).toBe(true);
    expect((await store.getById('manual-message'))?.sats).toBe(1);
    expect(await store.listReplies('manual-message')).toHaveLength(0);
    expect(events.some((event) => event['event'] === 'push.enqueue.failed')).toBe(true);
  });

  it('credits a heart receipt without notification stores', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-nostore',
      lightningAddress: 'zap-heart-nostore@example.com',
      messageId: 'm-heart-nostore',
    });
    await auth.createAccount({
      id: 'payer-heart-nostore',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-nostore'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-nostore',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-nostore',
      authorAccountId: 'acc-heart-nostore',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-nostore',
      paymentHash: 'c6'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-nostore',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-nostore'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c6'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listReplies(parentId)).toHaveLength(0);
  });

  it('names a heart notification Someone when the payer name is null', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-noname',
      lightningAddress: 'zap-heart-noname@example.com',
      messageId: 'm-heart-noname',
    });
    await auth.createAccount({
      id: 'payer-heart-noname',
      linkingKey: null,
      role: 'basis',
      name: null,
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-noname'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-noname',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-noname',
      authorAccountId: 'acc-heart-noname',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-noname',
      paymentHash: 'c7'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-noname',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-noname'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c7'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect((await notifications.listByRecipient('acc-heart-noname', 10))[0]?.name).toBe('Someone');
    expect(await store.listReplies(parentId)).toHaveLength(0);
  });

  it('notifies Someone for a heart when payer lookup throws', async () => {
    class ThrowingPayerAuthStore extends InMemoryAuthStore {
      override getAccount(id: string): Promise<Account | undefined> {
        if (id === 'payer-heart-payerboom') {
          return Promise.reject(new Error('payer lookup boom'));
        }
        return super.getAccount(id);
      }
    }
    const store = new InMemoryMessageStore();
    const auth = new ThrowingPayerAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-payerboom',
      lightningAddress: 'zap-heart-payerboom@example.com',
      messageId: 'm-heart-payerboom',
    });
    await auth.createAccount({
      id: 'payer-heart-payerboom',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-payerboom'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-payerboom',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-payerboom',
      authorAccountId: 'acc-heart-payerboom',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-payerboom',
      paymentHash: 'c8'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-payerboom',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-payerboom'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c8'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect(await store.listIndexedZapIngests()).toHaveLength(1);
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    expect((await notifications.listByRecipient('acc-heart-payerboom', 10))[0]?.name).toBe(
      'Someone',
    );
  });

  it('keeps a heart ingest indexed when notifyHeart rejects', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-heart-notifyboom',
      lightningAddress: 'zap-heart-notifyboom@example.com',
      messageId: 'm-heart-notifyboom',
    });
    await auth.createAccount({
      id: 'payer-heart-notifyboom',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-heart-notifyboom'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-heart-notifyboom',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-heart-notifyboom',
      authorAccountId: 'acc-heart-notifyboom',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'heart' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-heart-notifyboom',
      paymentHash: 'c9'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    const notifications = new InMemoryNotificationStore();
    notifications.create = async () => {
      throw new Error('notify boom');
    };
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-heart-notifyboom',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-heart-notifyboom'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c9'.repeat(32), amountMsat: 1000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    const events = loggedEvents(warn);
    warn.mockRestore();
    expect(await store.listIndexedZapIngests()).toHaveLength(1);
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect(await store.listReplies(parentId)).toHaveLength(0);
    expect(events.some((event) => event['event'] === 'push.enqueue.failed')).toBe(true);
    expect(events.some((event) => event['event'] === 'nostr.zap.rejected')).toBe(false);
  });

  it('keeps a 1-sat invoice without heart on the zap path', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-zap-one',
      lightningAddress: 'zap-one@example.com',
      messageId: 'm-zap-one',
    });
    await auth.createAccount({
      id: 'payer-zap-one',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-zap-one'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-zap-one',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-zap-one',
      authorAccountId: 'acc-zap-one',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: { content: 'one sat' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-zap-one',
      paymentHash: 'ff'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const notifications = new InMemoryNotificationStore();
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-zap-one',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-zap-one'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ff'.repeat(32), amountMsat: 1000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      notificationStore: notifications,
    });
    expect((await store.getById(parentId))?.sats).toBe(1);
    expect((await store.listReplies(parentId))[0]?.text).toBe('one sat');
    const forAuthor = await notifications.listByRecipient('acc-zap-one', 10);
    expect(forAuthor).toHaveLength(1);
    expect(forAuthor[0]?.type).toBe('zap');
  });

  it('does not attribute a gift reply to a 9734 pubkey when the invoice payer is gone', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-wrong-parent',
      lightningAddress: 'zap-wrong-parent@example.com',
      messageId: 'm-wrong-parent',
    });
    const zapSecret = generateSecretKey();
    const zapPub = getPublicKey(zapSecret);
    await auth.createAccount({
      id: 'payer-other',
      linkingKey: null,
      role: 'basis',
      name: 'Other',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-other'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await auth.setNostrKeyIfAbsent('payer-other', {
      pubkey: zapPub,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    await store.recordInvoiceAttempt({
      id: 'inv-wrong',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-missing',
      authorAccountId: 'acc-wrong-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'invoice comment' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-wrong',
      paymentHash: 'dd'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const zapReq = finalizeEvent(
      {
        kind: 9734,
        content: 'from other',
        created_at: 1_700_000_000,
        tags: [['p', 'aa'.repeat(32)]],
      },
      zapSecret,
    );
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-wrong',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-wrong'],
          ['description', JSON.stringify(zapReq)],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'dd'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('retries gift-reply after a lookup throw without rejecting the indexed receipt', async () => {
    let blows = true;
    class LookupBoomStore extends InMemoryMessageStore {
      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        if (blows) {
          return Promise.reject(new Error('lookup boom'));
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new LookupBoomStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-lookup-parent',
      lightningAddress: 'zap-lookup-parent@example.com',
      messageId: 'm-lookup-parent',
    });
    await auth.createAccount({
      id: 'payer-lookup',
      linkingKey: null,
      role: 'basis',
      name: 'Lou',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-lookup'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-lookup',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-lookup',
      authorAccountId: 'acc-lookup-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'later' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-lookup',
      paymentHash: 'ee'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-lookup',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-lookup'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ee'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const ingests = await store.listZapIngests(10);
    expect(ingests[0]?.outcome).toBe('indexed');
    expect(ingests.some((row) => row.outcome === 'rejected' && row.reason === 'error')).toBe(false);
    expect(await store.listReplies(parentId)).toEqual([]);
    blows = false;
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe('later');
  });

  it('keeps a receipt resolved from its invoice queued when a read before its gift reply fails', async () => {
    // The first pass cannot read the invoice, so the receipt is stored without
    // a payer; the next pass resolves the payer from the invoice
    // (`ensureGiftReplyFromReceipt`), where the payer is not stored yet.
    let blows = true;
    class LookupBoomStore extends InMemoryMessageStore {
      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        if (blows) {
          return Promise.reject(new Error('lookup boom'));
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new LookupBoomStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-queue-parent',
      lightningAddress: 'zap-queue-parent@example.com',
      messageId: 'm-queue-parent',
    });
    await auth.createAccount({
      id: 'payer-queue',
      linkingKey: null,
      role: 'basis',
      name: 'Quinn',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-queue'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-queue',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-queue',
      authorAccountId: 'acc-queue-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'queued' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-queue',
      paymentHash: 'e1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-queue',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-queue'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'e1'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const run = () =>
      ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => 1,
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      });
    await run();
    expect(await store.getZapReceiptGift('r-queue')).toMatchObject({ payerAccountId: null });
    expect(await store.listReplies(parentId)).toEqual([]);
    // The payer's key read of the gift reply fails once on the next pass.
    blows = false;
    const readKey = auth.getNostrPublicKey.bind(auth);
    let failed = false;
    vi.spyOn(auth, 'getNostrPublicKey').mockImplementation(async (accountId) => {
      if (accountId === 'payer-queue' && !failed) {
        failed = true;
        throw new Error('auth down');
      }
      return readKey(accountId);
    });
    await run();
    warn.mockRestore();
    expect(failed).toBe(true);
    // The failed read left the payer and comment, so the retry of the same pass
    // (`retryGiftReplies`) found the receipt in its queue and created the reply.
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe('queued');
    expect(await store.getZapReceiptGift('r-queue')).toMatchObject({
      payerAccountId: 'payer-queue',
      giftReplyId: replies[0]?.id,
    });
  });

  it('keeps later-resolved pinned invoice amounts instead of current spot rates', async () => {
    class LaterPinnedInvoiceStore extends InMemoryMessageStore {
      lookups = 0;

      override findOkInvoiceByPaymentHash(
        ...args: Parameters<InMemoryMessageStore['findOkInvoiceByPaymentHash']>
      ): ReturnType<InMemoryMessageStore['findOkInvoiceByPaymentHash']> {
        this.lookups += 1;
        if (this.lookups === 3 || this.lookups === 4) {
          return Promise.reject(new Error('pinned invoice lookup boom'));
        }
        return super.findOkInvoiceByPaymentHash(...args);
      }
    }
    const store = new LaterPinnedInvoiceStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-pin-parent',
      lightningAddress: 'zap-pin-parent@example.com',
      messageId: 'm-pin-parent',
      repayable: true,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-pin-note',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'acc-pin-parent',
      authorAccountId: 'acc-pin-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pin-note',
      paymentHash: 'f1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: true,
      amountUsd: '5.00',
      amountChf: null,
      amountEur: '4.50',
      amountPhp: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pin-note',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pin-note'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'f1'.repeat(32), amountMsat: 21_000 });
    const spotUrls: string[] = [];
    const fetchImpl: FetchFn = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('coinbase.com')) {
        spotUrls.push(url);
        return new Response(JSON.stringify({ data: { amount: '100000.00' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('frankfurter.app')) {
        spotUrls.push(url);
        return new Response(JSON.stringify({ rates: { CHF: 0.8, EUR: 0.9, PHP: 50 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return lnurlFetch(PROVIDER_PUBKEY)(input, init);
    };
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl,
    });
    const note = await store.getById(parentId);
    expect(note?.sats).toBe(21);
    expect(note?.amountUsd).toBe('5.00');
    expect(note?.amountChf).toBeNull();
    expect(note?.amountEur).toBe('4.50');
    expect(note?.amountPhp).toBeNull();
    expect(await store.listCreditPayers(parentId)).toEqual([
      {
        accountId: 'acc-pin-parent',
        sats: 21,
        usd: '5.00',
        chf: null,
        eur: '4.50',
        php: null,
      },
    ]);
    expect(store.lookups).toBe(7);
    expect(spotUrls).toEqual([]);
  });

  it('does not reject ingest when gift-reply lookup throws on a remembered indexed receipt', async () => {
    let giftLookupBlows = false;
    class GiftLookupBoomStore extends InMemoryMessageStore {
      override getZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['getZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['getZapReceiptGift']> {
        if (giftLookupBlows) {
          return Promise.reject(new Error('gift lookup boom'));
        }
        return super.getZapReceiptGift(...args);
      }
    }
    const store = new GiftLookupBoomStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-gift-lookup-mem',
      lightningAddress: 'zap-gift-lookup-mem@example.com',
      messageId: 'm-gift-lookup-mem',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-gift-lookup-mem',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-gift-lookup-mem'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c1'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.listZapIngests(10))[0]?.outcome).toBe('indexed');
    giftLookupBlows = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const events = warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => JSON.parse(arg) as Record<string, unknown>);
    warn.mockRestore();
    expect(events.some((e) => e['event'] === 'nostr.zap.gift_reply.failed')).toBe(true);
    expect(events.some((e) => e['event'] === 'nostr.zap.rejected')).toBe(false);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('indexed');
    expect(ingests.some((row) => row.outcome === 'rejected' && row.reason === 'error')).toBe(false);
    expect((await store.getById(parentId))?.sats).toBe(21);
  });

  it('skips gift-reply when a remembered indexed receipt is missing', async () => {
    let hideReceipt = false;
    class HideGiftStore extends InMemoryMessageStore {
      override getZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['getZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['getZapReceiptGift']> {
        if (hideReceipt) {
          return Promise.resolve(undefined);
        }
        return super.getZapReceiptGift(...args);
      }
    }
    const store = new HideGiftStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-gift-hide',
      lightningAddress: 'zap-gift-hide@example.com',
      messageId: 'm-gift-hide',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-gift-hide',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-gift-hide'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c3'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    hideReceipt = true;
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('indexed');
    expect(await store.listReplies('m-gift-hide')).toEqual([]);
  });

  it('does not ensure a gift-reply from an unverified remembered receipt frame', async () => {
    let giftLookups = 0;
    class CountGiftStore extends InMemoryMessageStore {
      override getZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['getZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['getZapReceiptGift']> {
        if (args[0] === 'r-gift-unverified') {
          giftLookups += 1;
        }
        return super.getZapReceiptGift(...args);
      }
    }
    const store = new CountGiftStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-gift-unverified',
      lightningAddress: 'zap-gift-unverified@example.com',
      messageId: 'm-gift-unverified',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-gift-unverified',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-gift-unverified'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c5'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    const lookupsAfterIndex = giftLookups;
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      verifyReceipt: () => false,
    });
    expect(giftLookups).toBe(lookupsAfterIndex);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.outcome).toBe('indexed');
  });

  it('relinks a gift reply with a deterministic id when the receipt update throws', async () => {
    let linkBlows = true;
    class LinkBoomStore extends InMemoryMessageStore {
      override updateZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['updateZapReceiptGift']> {
        if (linkBlows && args[1].giftReplyId !== undefined) {
          return Promise.reject(new Error('link boom'));
        }
        return super.updateZapReceiptGift(...args);
      }
    }
    const store = new LinkBoomStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-link-parent',
      lightningAddress: 'zap-link-parent@example.com',
      messageId: 'm-link-parent',
    });
    await auth.createAccount({
      id: 'payer-link',
      linkingKey: null,
      role: 'basis',
      name: 'Lia',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-link'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-link',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-link',
      authorAccountId: 'acc-link-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'once' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-link',
      paymentHash: '11'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-link',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-link'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listReplies(parentId)).toHaveLength(1);
    expect((await store.getZapReceiptGift('r-link'))?.giftReplyId).toBeNull();
    linkBlows = false;
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();
    const replies = await store.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect((await store.getZapReceiptGift('r-link'))?.giftReplyId).toBe(replies[0]?.id);
  });

  it('clears a pre-resolved account payer on a re-delivered receipt after its parent is hidden', async () => {
    const fixture = await memberGiftRetryFixture(
      'region1-hidden-redeliver',
      '8f27c34ad1906be5427a8190fc63de8ba4510d73e92f674cb8a13605ed49fa21',
    );
    const create = vi.spyOn(fixture.store, 'create');

    await ingest({
      store: fixture.store,
      auth: fixture.auth,
      querier: fixture.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(await fixture.store.getZapReceiptGift(fixture.receiptId)).toMatchObject({
      payerAccountId: fixture.payerId,
      giftReplyId: null,
    });
    const createsForParent = create.mock.calls.filter(
      ([row]) => row.parentId === fixture.parentId,
    ).length;
    expect(createsForParent).toBeGreaterThan(0);

    await fixture.store.markDeleted(fixture.parentId, new Date(2), fixture.payerId);
    await seedStore({
      store: fixture.store,
      auth: fixture.auth,
      accountId: 'region1-hidden-redeliver-keepalive',
      lightningAddress: 'region1-hidden-redeliver-keepalive@example.com',
      messageId: 'region1-hidden-redeliver-keepalive-parent',
      eventId: 'd3a86104bc7f9e254190a3f76d8cb5201e649af782c3156db9470e2af53c6819',
    });
    fixture.store.failGiftLinks = false;

    await ingest({
      store: fixture.store,
      auth: fixture.auth,
      querier: fixture.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect((await fixture.store.getZapReceiptGift(fixture.receiptId))?.payerAccountId).toBeNull();
    expect((await fixture.store.getZapReceiptGift(fixture.receiptId))?.giftReplyId).toBeNull();
    expect(create.mock.calls.filter(([row]) => row.parentId === fixture.parentId)).toHaveLength(
      createsForParent,
    );
  });

  it('clears a pre-resolved account payer after its parent is hidden', async () => {
    const fixture = await memberGiftRetryFixture('account-hidden-retry', 'b1'.repeat(32));
    const create = vi.spyOn(fixture.store, 'create');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store: fixture.store,
      auth: fixture.auth,
      querier: fixture.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await fixture.store.getZapReceiptGift(fixture.receiptId)).toMatchObject({
      payerAccountId: fixture.payerId,
      giftReplyId: null,
    });
    const replyCreatesAfterFirstIngest = create.mock.calls.filter(
      ([row]) => row.parentId === fixture.parentId,
    ).length;
    await fixture.store.markDeleted(fixture.parentId, new Date(2), fixture.payerId);
    fixture.store.failGiftLinks = false;

    await ingest({
      store: fixture.store,
      auth: fixture.auth,
      querier: fixture.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();

    expect((await fixture.store.getZapReceiptGift(fixture.receiptId))?.payerAccountId).toBeNull();
    expect(create.mock.calls.filter(([row]) => row.parentId === fixture.parentId)).toHaveLength(
      replyCreatesAfterFirstIngest,
    );
  });

  it('clears a pre-resolved account payer when the account disappears before retry', async () => {
    const fixture = await memberGiftRetryFixture('account-missing-retry', 'b2'.repeat(32));
    const create = vi.spyOn(fixture.store, 'create');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store: fixture.store,
      auth: fixture.auth,
      querier: fixture.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await fixture.store.getZapReceiptGift(fixture.receiptId)).toMatchObject({
      payerAccountId: fixture.payerId,
      giftReplyId: null,
    });
    const replyCreatesAfterFirstIngest = create.mock.calls.filter(
      ([row]) => row.parentId === fixture.parentId,
    ).length;
    await fixture.auth.deleteAccount(fixture.payerId);
    fixture.store.failGiftLinks = false;

    await ingest({
      store: fixture.store,
      auth: fixture.auth,
      querier: fixture.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();

    expect((await fixture.store.getZapReceiptGift(fixture.receiptId))?.payerAccountId).toBeNull();
    expect(create.mock.calls.filter(([row]) => row.parentId === fixture.parentId)).toHaveLength(
      replyCreatesAfterFirstIngest,
    );
  });

  it('clears a pre-resolved external payer when the pubkey is blocked before retry', async () => {
    class ExternalCreateFailureStore extends InMemoryMessageStore {
      failExternalCreates = true;

      override create(
        ...args: Parameters<InMemoryMessageStore['create']>
      ): ReturnType<InMemoryMessageStore['create']> {
        if (this.failExternalCreates && args[0].accountId === null && args[0].parentId !== null) {
          return Promise.reject(new Error('external create failed'));
        }
        return super.create(...args);
      }
    }
    const store = new ExternalCreateFailureStore();
    const scenario = await externalGiftRetryFixture(
      store,
      'external-blocked-retry',
      'b3'.repeat(32),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.getZapReceiptGift(scenario.fixture.receipt.id)).toMatchObject({
      payerPubkey: scenario.fixture.pubkey,
      zapRequestId: scenario.fixture.requestId,
      giftReplyId: null,
    });
    expect(await store.listReplies(scenario.parentId)).toEqual([]);
    await store.blockPubkeyAndHideRows(
      scenario.fixture.pubkey,
      new Date(2),
      'retry-staff',
      'blocked-reply',
    );
    store.failExternalCreates = false;

    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();

    expect((await store.getZapReceiptGift(scenario.fixture.receipt.id))?.payerPubkey).toBeNull();
    expect(await store.listReplies(scenario.parentId)).toEqual([]);
  });

  it('clears a pre-resolved external payer on a re-delivered receipt after its parent is hidden', async () => {
    const store = new GiftLinkFailureStore();
    const scenario = await externalGiftRetryFixture(
      store,
      'region2-hidden-redeliver',
      'd13c6f36d3c66a9cc5a56b7e3d26260b8132db94de72050be92900702e2b6dd3',
    );
    const create = vi.spyOn(store, 'create');

    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(await store.getZapReceiptGift(scenario.fixture.receipt.id)).toMatchObject({
      payerPubkey: scenario.fixture.pubkey,
      giftReplyId: null,
    });
    const replyCreatesAfterFirstIngest = create.mock.calls.filter(
      ([row]) => row.parentId === scenario.parentId,
    ).length;
    expect(replyCreatesAfterFirstIngest).toBeGreaterThan(0);

    await store.markDeleted(scenario.parentId, new Date(2), 'region2-hidden-redeliver-mod');
    await seedStore({
      store,
      auth: scenario.auth,
      accountId: 'region2-hidden-redeliver-keepalive',
      lightningAddress: 'region2-hidden-redeliver-keepalive@example.com',
      messageId: 'region2-hidden-redeliver-keepalive-parent',
      eventId: '79af968c8597d4bdc1937ab33a68ec5b317f0d3140862f390519380aad6dc55f',
    });
    store.failGiftLinks = false;

    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect((await store.getZapReceiptGift(scenario.fixture.receipt.id))?.payerPubkey).toBeNull();
    expect((await store.getZapReceiptGift(scenario.fixture.receipt.id))?.giftReplyId).toBeNull();
    expect(create.mock.calls.filter(([row]) => row.parentId === scenario.parentId)).toHaveLength(
      replyCreatesAfterFirstIngest,
    );
  });

  it('clears a pre-resolved external payer after its parent is hidden', async () => {
    const store = new GiftLinkFailureStore();
    const scenario = await externalGiftRetryFixture(
      store,
      'external-hidden-retry',
      'b4'.repeat(32),
    );
    const create = vi.spyOn(store, 'create');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.getZapReceiptGift(scenario.fixture.receipt.id)).toMatchObject({
      payerPubkey: scenario.fixture.pubkey,
      giftReplyId: null,
    });
    const replyCreatesAfterFirstIngest = create.mock.calls.filter(
      ([row]) => row.parentId === scenario.parentId,
    ).length;
    await store.markDeleted(scenario.parentId, new Date(2), 'retry-moderator');
    store.failGiftLinks = false;

    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();

    expect((await store.getZapReceiptGift(scenario.fixture.receipt.id))?.payerPubkey).toBeNull();
    expect(create.mock.calls.filter(([row]) => row.parentId === scenario.parentId)).toHaveLength(
      replyCreatesAfterFirstIngest,
    );
  });

  it('relinks a pre-resolved external gift reply after its first link write fails', async () => {
    const store = new GiftLinkFailureStore();
    const scenario = await externalGiftRetryFixture(store, 'external-link-retry', 'b5'.repeat(32));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.getZapReceiptGift(scenario.fixture.receipt.id)).toMatchObject({
      payerPubkey: scenario.fixture.pubkey,
      zapRequestId: scenario.fixture.requestId,
      giftReplyId: null,
    });
    expect(await store.listReplies(scenario.parentId)).toHaveLength(1);
    store.failGiftLinks = false;

    await ingest({
      store,
      auth: scenario.auth,
      querier: scenario.querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_700_000_200_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    warn.mockRestore();

    const replies = await store.listReplies(scenario.parentId);
    expect(replies).toHaveLength(1);
    expect((await store.getZapReceiptGift(scenario.fixture.receipt.id))?.giftReplyId).toBe(
      replies[0]?.id,
    );
  });

  it('skips gift-reply insert when the receipt vanishes after the payer link', async () => {
    let giftGets = 0;
    class VanishReceiptStore extends InMemoryMessageStore {
      override getZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['getZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['getZapReceiptGift']> {
        // The manual-settle guard also looks up its own receipt id; count only the real one.
        if (args[0] !== 'r-vanish') {
          return super.getZapReceiptGift(...args);
        }
        giftGets += 1;
        if (giftGets >= 2) {
          return Promise.resolve(undefined);
        }
        return super.getZapReceiptGift(...args);
      }
    }
    const store = new VanishReceiptStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-vanish-parent',
      lightningAddress: 'zap-vanish-parent@example.com',
      messageId: 'm-vanish-parent',
    });
    await auth.createAccount({
      id: 'payer-vanish',
      linkingKey: null,
      role: 'basis',
      name: 'Val',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-vanish'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-vanish',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-vanish',
      authorAccountId: 'acc-vanish-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: '' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-vanish',
      paymentHash: '22'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-vanish',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-vanish'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '22'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listReplies(parentId)).toHaveLength(0);
  });

  it('skips gift-reply insert when giftReplyId is already set', async () => {
    let giftGets = 0;
    class LinkedReceiptStore extends InMemoryMessageStore {
      override getZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['getZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['getZapReceiptGift']> {
        // The manual-settle guard also looks up its own receipt id; count only the real one.
        if (args[0] !== 'r-linked') {
          return super.getZapReceiptGift(...args);
        }
        giftGets += 1;
        return super.getZapReceiptGift(...args).then((row) => {
          if (giftGets >= 2 && row !== undefined) {
            return { ...row, giftReplyId: 'already-linked' };
          }
          return row;
        });
      }
    }
    const store = new LinkedReceiptStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-linked-parent',
      lightningAddress: 'zap-linked-parent@example.com',
      messageId: 'm-linked-parent',
    });
    await auth.createAccount({
      id: 'payer-linked',
      linkingKey: null,
      role: 'basis',
      name: 'Lee',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-linked'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-linked',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-linked',
      authorAccountId: 'acc-linked-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: '' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-linked',
      paymentHash: '33'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-linked',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-linked'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '33'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listReplies(parentId)).toHaveLength(0);
  });

  it('drops a gift receipt when the parent row is gone', async () => {
    class MissingParentStore extends InMemoryMessageStore {
      override getById(): ReturnType<InMemoryMessageStore['getById']> {
        return Promise.resolve(undefined);
      }
    }
    const store = new MissingParentStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-missing-parent',
      lightningAddress: 'zap-missing-parent@example.com',
      messageId: 'm-missing-parent',
    });
    await auth.createAccount({
      id: 'payer-missing-parent',
      linkingKey: null,
      role: 'basis',
      name: 'Mo',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-missing-parent'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-missing-parent',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-missing-parent',
      authorAccountId: 'acc-missing-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'gone' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-missing-parent',
      paymentHash: '22'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-missing-parent',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-missing-parent'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '22'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getZapReceiptGift('r-missing-parent'))?.payerAccountId).toBeNull();
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('clears a late-resolved member payer when the parent row is gone', async () => {
    class MissingParentStore extends InMemoryMessageStore {
      readonly payerClears: string[] = [];

      override getById(): ReturnType<InMemoryMessageStore['getById']> {
        return Promise.resolve(undefined);
      }

      override updateZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['updateZapReceiptGift']> {
        if (args[1].payerAccountId === null) {
          this.payerClears.push(args[0]);
        }
        return super.updateZapReceiptGift(...args);
      }
    }
    class LatePayerAuthStore extends InMemoryAuthStore {
      pubkeyLookups = 0;

      override getAccountByPubkey(pubkey: string): Promise<Account | undefined> {
        this.pubkeyLookups += 1;
        if (this.pubkeyLookups === 1) {
          return Promise.resolve(undefined);
        }
        return super.getAccountByPubkey(pubkey);
      }
    }
    const store = new MissingParentStore();
    const auth = new LatePayerAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-late-payer-parent',
      lightningAddress: 'zap-late-payer-parent@example.com',
      messageId: 'm-late-payer-parent',
    });
    const fixture = externalZapFixture({
      receiptId: 'r-late-payer-parent',
      bolt11: 'lnbc-late-payer-parent',
      content: 'late member gift',
    });
    await auth.createAccount({
      id: 'payer-late-parent',
      linkingKey: null,
      role: 'basis',
      name: 'Late',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-late-parent'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await auth.setNostrKeyIfAbsent('payer-late-parent', {
      pubkey: fixture.pubkey,
      ciphertext: new Uint8Array(8),
      kekId: 1,
      custody: 'custodial',
    });
    mockedDecode.mockReturnValue({ paymentHash: 'c3'.repeat(32), amountMsat: 21_000 });
    mockedInspect.mockReturnValue({
      paymentHash: 'c3'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: fixture.descriptionHash,
      expirySeconds: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [fixture.receipt];

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1_800_000_000_000,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });

    expect(auth.pubkeyLookups).toBe(2);
    expect(store.payerClears).toEqual([fixture.receipt.id]);
    expect((await store.getZapReceiptGift(fixture.receipt.id))?.payerAccountId).toBeNull();
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('does not insert a gift-reply when the parent is soft-deleted on first ingest', async () => {
    const deletedAt = new Date('2026-09-01T00:00:00.000Z');
    const payerClears: string[] = [];
    class DeletedParentStore extends InMemoryMessageStore {
      override getById(id: string): ReturnType<InMemoryMessageStore['getById']> {
        return super.getById(id).then((row): MessageRow | undefined => {
          if (row === undefined) {
            return undefined;
          }
          return { ...row, deletedAt };
        });
      }

      override updateZapReceiptGift(
        ...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>
      ): ReturnType<InMemoryMessageStore['updateZapReceiptGift']> {
        if (args[1].payerAccountId === null) {
          payerClears.push(args[0]);
        }
        return super.updateZapReceiptGift(...args);
      }
    }
    const store = new DeletedParentStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-deleted-parent',
      lightningAddress: 'zap-deleted-parent@example.com',
      messageId: 'm-deleted-parent',
    });
    await auth.createAccount({
      id: 'payer-deleted-parent',
      linkingKey: null,
      role: 'basis',
      name: 'Del',
      location: null,
      forumLawsDismissed: false,
      viewKey: viewKeyFor('payer-deleted-parent'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-deleted-parent',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: parentId,
      payerAccountId: 'payer-deleted-parent',
      authorAccountId: 'acc-deleted-parent',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'hidden parent' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-deleted-parent',
      paymentHash: 'c2'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-deleted-parent',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-deleted-parent'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c2'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(payerClears).toEqual(['r-deleted-parent']);
    expect((await store.getZapReceiptGift('r-deleted-parent'))?.payerAccountId).toBeNull();
    expect(await store.listReplies(parentId)).toEqual([]);
  });

  it('retries without a bolt11 tag and when decodeBolt11 returns null', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const parentId = await seedStore({
      store,
      auth,
      accountId: 'acc-nobolt-parent',
      lightningAddress: 'zap-nobolt-parent@example.com',
      messageId: 'm-nobolt-parent',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-nobolt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-nobolt'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ab'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.getById(parentId))?.sats).toBe(21);
    querier.events = [
      {
        id: 'r-nobolt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [['e', NOTE_EVENT_ID]],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    querier.events = [
      {
        id: 'r-nobolt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-nobolt'],
        ],
      },
    ];
    mockedDecode.mockReturnValue(null);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect(await store.listReplies(parentId)).toEqual([]);
  });
});

describe('conversation zap ingest', () => {
  it('rejects a conversation receipt whose payment hash was manually settled', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
      lightningAddress: 'settled-pn@example.com',
    });
    const paymentHash = '2c'.repeat(32);
    await seedManualInvoice(store, paymentHash);
    expect(
      (
        await settleInvoiceManually({
          store,
          auth,
          now: () => 1,
          paymentHash,
          note: 'wallet evidence',
        })
      ).ok,
    ).toBe(true);

    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'manual-payer',
      'manual-author',
      new Date('2026-09-18T12:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'settled-conversation-invoice',
      createdAt: new Date('2026-09-18T12:00:00.000Z'),
      messageId: 'manual-message',
      payerAccountId: 'manual-payer',
      authorAccountId: 'manual-author',
      amountSats: 210_000,
      lightningAddress: 'settled-pn@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-settled-pn',
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: '29292929-2929-4929-8929-292929292929',
    });
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 210_000_000 });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'settled-conversation-receipt',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-settled-pn'],
        ],
      },
    ];
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 2,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    });

    expect(await conversations.listMessages(thread.id, 10)).toEqual([]);
    expect((await store.getById('manual-message'))?.sats).toBe(210_000);
    expect(
      (await store.listZapIngests(10)).some(
        (row) =>
          row.receiptId === 'settled-conversation-receipt' &&
          row.outcome === 'rejected' &&
          row.reason === 'settled',
      ),
    ).toBe(true);
  });

  it('appends a PN gift and does not credit the profile note', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-recv',
      lightningAddress: 'recv@example.com',
      messageId: 'm-pn-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-pay',
      'acc-pn-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await store.recordInvoiceAttempt({
      id: 'inv-pn',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-pay',
      authorAccountId: 'acc-pn-recv',
      amountSats: 21,
      lightningAddress: 'recv@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn',
      fiatPinned: true,
      amountUsd: '5.00',
      amountChf: '4.00',
      amountEur: '4.50',
      amountPhp: '280.00',
      paymentHash: 'ab'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ab'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
      fiatRates: new InMemoryFiatStore(),
    });
    expect((await store.getById(profileId))?.sats).toBe(0);
    expect(await store.listReplies(profileId)).toEqual([]);
    const rows = await conversations.listMessages(thread.id, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(giftId);
    expect(rows[0]?.text).toBe('thanks');
    expect(rows[0]?.sats).toBe(21);
    expect(rows[0]?.amountUsd).toBe('5.00');
    expect(rows[0]?.amountChf).toBe('4.00');
    expect(rows[0]?.amountEur).toBe('4.50');
    expect(rows[0]?.amountPhp).toBe('280.00');
    expect(rows[0]?.nostrPublishState).toBe('pending');
    expect(rows[0]?.mentions).toBeUndefined();
  });

  it('stores a profile mark on a paid inbox gift and does not mark an address', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-recv-mark',
      lightningAddress: 'recv-mark@example.com',
      messageId: 'm-pn-profile-mark',
    });
    await auth.createAccount({
      id: 'acc-pn-pay-mark',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-pay-mark'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    await auth.createAccount({
      id: 'marites',
      linkingKey: null,
      role: 'basis',
      name: 'Marites Villanueva',
      username: 'marites',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('marites'),
      createdAt: 3,
      rulesAgreedAt: null,
    });
    await verifyWallet(auth, 'marites', 'marites');
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-pay-mark',
      'acc-pn-recv-mark',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await store.recordInvoiceAttempt({
      id: 'inv-pn-mark',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-pay-mark',
      authorAccountId: 'acc-pn-recv-mark',
      amountSats: 21,
      lightningAddress: 'recv-mark@example.com',
      zapRequest: {
        tags: [['e', NOTE_EVENT_ID]],
        content: 'see @Marites ada@example.net',
      },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-mark',
      paymentHash: 'ae'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-mark',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-mark'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ae'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
      fiatRates: new InMemoryFiatStore(),
    });
    const rows = await conversations.listMessages(thread.id, 10);
    expect(rows[0]?.text).toBe('see @Marites ada@example.net');
    expect(rows[0]?.mentions).toEqual([{ accountId: 'marites', username: 'marites' }]);
  });

  it('indexes an already-inserted PN gift on a second tick without rejecting', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-recv2',
      lightningAddress: 'recv2@example.com',
      messageId: 'm-pn-profile-2',
    });
    await auth.createAccount({
      id: 'acc-pn-pay2',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-pay2'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-pay2',
      'acc-pn-recv2',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await store.recordInvoiceAttempt({
      id: 'inv-pn-2',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-pay2',
      authorAccountId: 'acc-pn-recv2',
      amountSats: 21,
      lightningAddress: 'recv2@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-2',
      paymentHash: 'ac'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-2',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-2'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ac'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
        fiatRates: new InMemoryFiatStore(),
      });
      warn.mockClear();
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
      });
      const rows = await conversations.listMessages(thread.id, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(giftId);
      expect(
        (await store.listZapIngests(10)).some(
          (row) => row.receiptId === 'r-pn-2' && row.outcome === 'indexed',
        ),
      ).toBe(true);
      expect(loggedEvents(warn).some((event) => event['event'] === 'nostr.zap.rejected')).toBe(
        false,
      );
      expect((await store.listLatest(10)).some((row) => row.eventId === NOTE_EVENT_ID)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('indexes a pre-existing PN gift on a cold ingest without claiming', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-recv-cold',
      lightningAddress: 'recv-cold@example.com',
      messageId: 'm-pn-profile-cold',
    });
    await auth.createAccount({
      id: 'acc-pn-pay-cold',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-pay-cold'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-pay-cold',
      'acc-pn-recv-cold',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = '99999999-9999-4999-8999-999999999999';
    await conversations.appendMessage({
      id: giftId,
      conversationId: thread.id,
      text: 'thanks',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      senderAccountId: 'acc-pn-pay-cold',
      senderPubkey: null,
      name: 'Pat',
      ...unsignedConversationDefaults(),
      sats: 21,
    });
    await store.recordInvoiceAttempt({
      id: 'inv-pn-cold',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-pay-cold',
      authorAccountId: 'acc-pn-recv-cold',
      amountSats: 21,
      lightningAddress: 'recv-cold@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-cold',
      paymentHash: 'b2'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-cold',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-cold'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'b2'.repeat(32), amountMsat: 21_000 });
    const claim = vi.spyOn(store, 'claimZapPayment');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
      });
      const rows = await conversations.listMessages(thread.id, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(giftId);
      expect(
        (await store.listZapIngests(10)).some(
          (row) => row.receiptId === 'r-pn-cold' && row.outcome === 'indexed',
        ),
      ).toBe(true);
      expect(loggedEvents(warn).some((event) => event['event'] === 'nostr.zap.rejected')).toBe(
        false,
      );
      expect(claim).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      claim.mockRestore();
    }
  });

  it('does not query relays for a conversation e-tag whose PN gift already exists', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-recv3',
      lightningAddress: 'recv3@example.com',
      messageId: 'm-pn-profile-3',
    });
    await auth.createAccount({
      id: 'acc-pn-pay3',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-pay3'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-pay3',
      'acc-pn-recv3',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const conversationEventId = 'cd'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-pn-3',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-pay3',
      authorAccountId: 'acc-pn-recv3',
      amountSats: 21,
      lightningAddress: 'recv3@example.com',
      zapRequest: { tags: [['e', conversationEventId]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-3',
      paymentHash: 'ad'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    await conversations.appendMessage({
      id: giftId,
      conversationId: thread.id,
      text: 'thanks',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      senderAccountId: 'acc-pn-pay3',
      senderPubkey: null,
      name: 'Pat',
      ...unsignedConversationDefaults(),
      sats: 21,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-3',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', conversationEventId],
          ['bolt11', 'lnbc-pn-3'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ad'.repeat(32), amountMsat: 21_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
      });
      expect(
        querier.calls.some(
          (call) =>
            Array.isArray(call.filter['#e']) &&
            (call.filter['#e'] as string[]).includes(conversationEventId),
        ),
      ).toBe(false);
      expect(loggedEvents(warn).some((event) => event['event'] === 'nostr.zap.rejected')).toBe(
        false,
      );
      expect(await conversations.listMessages(thread.id, 10)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('queries a shared PN e-tag when only the first invoice gift exists', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-shared-recv',
      eventId: null,
      lightningAddress: 'shared-recv@example.com',
      messageId: 'm-pn-shared-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-shared-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-shared-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-shared-pay',
      'acc-pn-shared-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const firstGiftId = '12121212-1212-4121-8121-121212121212';
    const secondGiftId = '34343434-3434-4343-8343-343434343434';
    const sharedEventId = 'bc'.repeat(32);
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-pn-shared-first',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-shared-pay',
      authorAccountId: 'acc-pn-shared-recv',
      amountSats: 21,
      lightningAddress: 'shared-recv@example.com',
      zapRequest: { tags: [['e', sharedEventId]], content: 'first gift' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-shared-first',
      paymentHash: 'c1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: firstGiftId,
    };
    await store.recordInvoiceAttempt(invoice);
    await store.recordInvoiceAttempt({
      ...invoice,
      id: 'inv-pn-shared-second',
      createdAt: new Date('2026-08-28T00:00:01.000Z'),
      zapRequest: { tags: [['e', sharedEventId]], content: 'second gift' },
      pr: 'lnbc-pn-shared-second',
      paymentHash: 'c2'.repeat(32),
      conversationMessageId: secondGiftId,
    });
    await conversations.appendMessage({
      id: firstGiftId,
      conversationId: thread.id,
      text: 'first gift',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      senderAccountId: 'acc-pn-shared-pay',
      senderPubkey: null,
      name: 'Pat',
      ...unsignedConversationDefaults(),
      sats: 21,
    });
    const append = vi.spyOn(conversations, 'appendMessage');
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-shared-second',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', sharedEventId],
          ['bolt11', 'lnbc-pn-shared-second'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'c2'.repeat(32), amountMsat: 21_000 });

    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    });

    expect(
      querier.calls.some(
        (call) =>
          Array.isArray(call.filter['#e']) &&
          (call.filter['#e'] as string[]).includes(sharedEventId),
      ),
    ).toBe(true);
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ id: secondGiftId }));
    expect((await conversations.listMessages(thread.id, 10)).map((row) => row.id)).toEqual([
      firstGiftId,
      secondGiftId,
    ]);
    append.mockRestore();
  });

  it('logs allowlisted catch fields without the error message', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-catch-recv',
      lightningAddress: 'catch-recv@example.com',
      messageId: 'm-pn-catch-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-catch-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-catch-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-catch-pay',
      'acc-pn-catch-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await store.recordInvoiceAttempt({
      id: 'inv-pn-catch-dup',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-catch-pay',
      authorAccountId: 'acc-pn-catch-recv',
      amountSats: 21,
      lightningAddress: 'catch-recv@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-catch-dup',
      paymentHash: 'ae'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-catch-dup',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-catch-dup'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'ae'.repeat(32), amountMsat: 21_000 });
    const claim = vi.spyOn(store, 'claimZapPayment').mockRejectedValueOnce(
      Object.assign(new Error('invalid input syntax for type uuid: "secret-value"'), {
        code: 'ERR_POSTGRES_SERVER_ERROR',
        errno: '23505',
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
      });
      const event = loggedEvents(warn).find((row) => row['event'] === 'nostr.zap.rejected');
      expect(event).toEqual(
        expect.objectContaining({
          event: 'nostr.zap.rejected',
          reason: 'error',
          name: 'Error',
          code: 'ERR_POSTGRES_SERVER_ERROR',
          errno: '23505',
        }),
      );
      expect(event).not.toHaveProperty('error');
      expect(warn.mock.calls.flat().join('\n')).not.toContain('secret-value');
    } finally {
      warn.mockRestore();
      claim.mockRestore();
    }
  });

  it('logs only the reason for primitive and null catches', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-catch-recv2',
      lightningAddress: 'catch-recv2@example.com',
      messageId: 'm-pn-catch-profile-2',
    });
    await auth.createAccount({
      id: 'acc-pn-catch-pay2',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-catch-pay2'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-catch-pay2',
      'acc-pn-catch-recv2',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await store.recordInvoiceAttempt({
      id: 'inv-pn-catch-plain',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-catch-pay2',
      authorAccountId: 'acc-pn-catch-recv2',
      amountSats: 21,
      lightningAddress: 'catch-recv2@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-catch-plain',
      paymentHash: 'af'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-catch-plain',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-catch-plain'],
        ],
      },
      {
        id: 'r-pn-catch-null',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-catch-plain'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'af'.repeat(32), amountMsat: 21_000 });
    const claim = vi
      .spyOn(store, 'claimZapPayment')
      .mockRejectedValueOnce('plain')
      .mockRejectedValueOnce(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
      });
      const events = loggedEvents(warn).filter((row) => row['event'] === 'nostr.zap.rejected');
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event?.['reason']).toBe('error');
        expect(event).not.toHaveProperty('name');
        expect(event).not.toHaveProperty('error');
        expect(event).not.toHaveProperty('code');
        expect(event).not.toHaveProperty('errno');
      }
    } finally {
      warn.mockRestore();
      claim.mockRestore();
    }
  });

  it('omits catch fields outside the allowlist', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-catch-recv3',
      lightningAddress: 'catch-recv3@example.com',
      messageId: 'm-pn-catch-profile-3',
    });
    await auth.createAccount({
      id: 'acc-pn-catch-pay3',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-catch-pay3'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-catch-pay3',
      'acc-pn-catch-recv3',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await store.recordInvoiceAttempt({
      id: 'inv-pn-catch-trunc',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-catch-pay3',
      authorAccountId: 'acc-pn-catch-recv3',
      amountSats: 21,
      lightningAddress: 'catch-recv3@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-catch-trunc',
      paymentHash: 'b0'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-catch-trunc',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-catch-trunc'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'b0'.repeat(32), amountMsat: 21_000 });
    const rejected = Object.assign(new Error('do not log me'), {
      name: 'Postgres-Error',
      code: 'BAD CODE',
      errno: 23505,
    });
    const claim = vi.spyOn(store, 'claimZapPayment').mockRejectedValueOnce(rejected);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
      });
      const event = loggedEvents(warn).find((row) => row['event'] === 'nostr.zap.rejected');
      expect(event?.['reason']).toBe('error');
      expect(event).not.toHaveProperty('name');
      expect(event).not.toHaveProperty('error');
      expect(event).not.toHaveProperty('code');
      expect(event).not.toHaveProperty('errno');
    } finally {
      warn.mockRestore();
      claim.mockRestore();
    }
  });

  it('omits non-string code and disallowed errno while retaining a safe name', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-catch-recv4',
      lightningAddress: 'catch-recv4@example.com',
      messageId: 'm-pn-catch-profile-4',
    });
    await auth.createAccount({
      id: 'acc-pn-catch-pay4',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-catch-pay4'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-catch-pay4',
      'acc-pn-catch-recv4',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    const giftId = '10101010-1010-4101-8101-101010101010';
    await store.recordInvoiceAttempt({
      id: 'inv-pn-catch-empty',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-catch-pay4',
      authorAccountId: 'acc-pn-catch-recv4',
      amountSats: 21,
      lightningAddress: 'catch-recv4@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-catch-empty',
      paymentHash: 'b1'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-catch-empty',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-catch-empty'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: 'b1'.repeat(32), amountMsat: 21_000 });
    const claim = vi.spyOn(store, 'claimZapPayment').mockRejectedValueOnce(
      Object.assign(new Error('do not log me either'), {
        name: 'PostgresError',
        code: 23505,
        errno: 'BAD-ERRNO',
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => Date.parse('2026-08-28T00:00:00.000Z'),
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        conversations,
      });
      const event = loggedEvents(warn).find((row) => row['event'] === 'nostr.zap.rejected');
      expect(event?.['reason']).toBe('error');
      expect(event?.['name']).toBe('PostgresError');
      expect(event).not.toHaveProperty('error');
      expect(event).not.toHaveProperty('code');
      expect(event).not.toHaveProperty('errno');
    } finally {
      warn.mockRestore();
      claim.mockRestore();
    }
  });

  it('appends a gift-only PN row for a nameless payer', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-anon-recv',
      lightningAddress: 'anon-recv@example.com',
      messageId: 'm-pn-anon-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-anon-pay',
      linkingKey: null,
      role: 'basis',
      name: '',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-anon-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    await ensureAccountNostrKey(auth, 'acc-pn-anon-pay', parseNostrKek('11'.repeat(32)));
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-anon-pay',
      'acc-pn-anon-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-pn-anon',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-anon-pay',
      authorAccountId: 'acc-pn-anon-recv',
      amountSats: 21,
      lightningAddress: 'anon-recv@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]] },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-anon',
      paymentHash: '33'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-anon',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-anon'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '33'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    });
    const rows = await conversations.listMessages(thread.id, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe('');
    expect(rows[0]?.nostrPublishState).toBe('skipped');
    expect(rows[0]?.name.length).toBeGreaterThan(0);
    expect(rows[0]?.senderPubkey).not.toBeNull();
  });

  it('appends a PN gift when the payer account is missing', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-gone-recv',
      lightningAddress: 'gone-recv@example.com',
      messageId: 'm-pn-gone-profile',
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-gone-pay',
      'acc-pn-gone-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-pn-gone',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-gone-pay',
      authorAccountId: 'acc-pn-gone-recv',
      amountSats: 21,
      lightningAddress: 'gone-recv@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]] },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-gone',
      paymentHash: '44'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-gone',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-gone'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '44'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    });
    const rows = await conversations.listMessages(thread.id, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.senderPubkey).toBeNull();
  });

  it('queries a conversation invoice e-tag when listLatest has no signed notes', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'acc-pn-unsigned',
      eventId: null,
      lightningAddress: 'unsigned-pn@example.com',
      messageId: 'm-pn-unsigned',
    });
    await store.recordInvoiceAttempt({
      id: 'inv-pn-e',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: 'm-pn-unsigned',
      payerAccountId: 'acc-pn-unsigned',
      authorAccountId: 'acc-pn-unsigned',
      amountSats: 21,
      lightningAddress: 'unsigned-pn@example.com',
      zapRequest: { tags: [['e', 'ff'.repeat(32)]] },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-e',
      paymentHash: 'cd'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      conversationMessageId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    });
    const querier = new RecordingQuerier();
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
    });
    expect(querier.calls.length).toBeGreaterThan(0);
    const filter = querier.calls[0]?.filter as { '#e'?: string[] };
    expect(filter['#e']).toContain('ff'.repeat(32));
  });

  it('rejects a conversation invoice when the PN store is omitted', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-omit',
      lightningAddress: 'omit@example.com',
      messageId: 'm-pn-omit',
    });
    await store.recordInvoiceAttempt({
      id: 'inv-pn-omit',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-omit',
      authorAccountId: 'acc-pn-omit',
      amountSats: 21,
      lightningAddress: 'omit@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]] },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-omit',
      paymentHash: '11'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      conversationMessageId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-omit',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-omit'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '11'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
    });
    expect((await store.listZapIngests(10))[0]?.reason).toBe('conversation');
    expect((await store.getById(profileId))?.sats).toBe(0);
  });

  it('skips gift-reply on a remembered conversation invoice', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-mem',
      lightningAddress: 'mem@example.com',
      messageId: 'm-pn-mem',
    });
    await auth.createAccount({
      id: 'acc-pn-mem-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-mem-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-mem-pay',
      'acc-pn-mem',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-pn-mem',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-mem-pay',
      authorAccountId: 'acc-pn-mem',
      amountSats: 21,
      lightningAddress: 'mem@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'later' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-mem',
      paymentHash: '22'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-mem',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-mem'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '22'.repeat(32), amountMsat: 21_000 });
    const args = {
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    };
    await ingest(args);
    await ingest(args);
    expect(await store.listReplies(profileId)).toEqual([]);
    expect(await conversations.listMessages(thread.id, 10)).toHaveLength(1);
  });

  it('rejects a conversation gift when the receipt pubkey does not match', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-pk-recv',
      lightningAddress: 'pn-pubkey@example.com',
      messageId: 'm-pn-pk-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-pk-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-pk-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-pk-pay',
      'acc-pn-pk-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-pn-pk',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-pk-pay',
      authorAccountId: 'acc-pn-pk-recv',
      amountSats: 21,
      lightningAddress: 'pn-pubkey@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-pk',
      paymentHash: '55'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: '55555555-5555-4555-8555-555555555555',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-pk',
        pubkey: 'bb'.repeat(32),
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-pk'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '55'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    });
    expect((await store.listZapIngests(10))[0]?.reason).toBe('pubkey');
    expect(await conversations.listMessages(thread.id, 10)).toEqual([]);
    expect((await store.getById(profileId))?.sats).toBe(0);
    expect(await store.listReplies(profileId)).toEqual([]);
  });

  it('rejects a conversation gift when the LNURL provider is unresolved', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-prov-recv',
      lightningAddress: 'pn-provider@example.com',
      messageId: 'm-pn-prov-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-prov-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-prov-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-prov-pay',
      'acc-pn-prov-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-pn-prov',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-prov-pay',
      authorAccountId: 'acc-pn-prov-recv',
      amountSats: 21,
      lightningAddress: 'pn-provider@example.com',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-prov',
      paymentHash: '66'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: '66666666-6666-4666-8666-666666666666',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-prov',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-prov'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '66'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: failFetch(),
      conversations,
    });
    expect((await store.listZapIngests(10))[0]?.reason).toBe('provider');
    expect(await conversations.listMessages(thread.id, 10)).toEqual([]);
    expect((await store.getById(profileId))?.sats).toBe(0);
    expect(await store.listReplies(profileId)).toEqual([]);
  });

  it('rejects a conversation gift when the invoice lightning address is missing', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-addr-recv',
      lightningAddress: 'pn-addr-null@example.com',
      messageId: 'm-pn-addr-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-addr-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-addr-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-addr-pay',
      'acc-pn-addr-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-pn-addr',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-addr-pay',
      authorAccountId: 'acc-pn-addr-recv',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-addr',
      paymentHash: '77'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: '77777777-7777-4777-8777-777777777777',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-addr',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-addr'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '77'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    });
    expect((await store.listZapIngests(10))[0]?.reason).toBe('address');
    expect(await conversations.listMessages(thread.id, 10)).toEqual([]);
    expect((await store.getById(profileId))?.sats).toBe(0);
    expect(await store.listReplies(profileId)).toEqual([]);
  });

  it('rejects a conversation gift when the invoice lightning address is blank', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const profileId = await seedStore({
      store,
      auth,
      accountId: 'acc-pn-blank-recv',
      lightningAddress: 'pn-addr-blank@example.com',
      messageId: 'm-pn-blank-profile',
    });
    await auth.createAccount({
      id: 'acc-pn-blank-pay',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('acc-pn-blank-pay'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-pn-blank-pay',
      'acc-pn-blank-recv',
      new Date('2026-08-28T00:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-pn-blank',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: profileId,
      payerAccountId: 'acc-pn-blank-pay',
      authorAccountId: 'acc-pn-blank-recv',
      amountSats: 21,
      lightningAddress: '   ',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-pn-blank',
      paymentHash: '88'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: '88888888-8888-4888-8888-888888888888',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-pn-blank',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-pn-blank'],
        ],
      },
    ];
    mockedDecode.mockReturnValue({ paymentHash: '88'.repeat(32), amountMsat: 21_000 });
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-08-28T00:00:00.000Z'),
      fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
      conversations,
    });
    expect((await store.listZapIngests(10))[0]?.reason).toBe('address');
    expect(await conversations.listMessages(thread.id, 10)).toEqual([]);
    expect((await store.getById(profileId))?.sats).toBe(0);
    expect(await store.listReplies(profileId)).toEqual([]);
  });

  it('hot mode skips enumeration and does not retry gift replies', async () => {
    const auth = new InMemoryAuthStore();
    await auth.createAccount({
      id: 'hot-author',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('hot-author'),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await auth.createAccount({
      id: 'hot-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('hot-payer'),
      createdAt: 2,
      rulesAgreedAt: null,
    });
    class BoomListLatestStore extends InMemoryMessageStore {
      override listLatest(_limit: number): Promise<MessageListRow[]> {
        throw new Error('listLatest must not run in hot mode');
      }
    }
    const store = new BoomListLatestStore();
    await store.create({
      id: 'm-hot-parent',
      accountId: 'hot-author',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: NOTE_EVENT_ID,
    });
    await store.recordZapReceipt('r-hot-pending', 'm-hot-parent', 7, null);
    await store.updateZapReceiptGift('r-hot-pending', {
      payerAccountId: 'hot-payer',
      comment: 'pending gift',
    });
    const querier = new RecordingQuerier();
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
      eventIds: [NOTE_EVENT_ID, '', NOTE_EVENT_ID],
    });
    expect(querier.calls).toHaveLength(1);
    expect(querier.calls[0]?.filter).toEqual({
      kinds: [9735],
      '#e': [NOTE_EVENT_ID],
      limit: 200,
    });
    expect(await store.listReplies('m-hot-parent')).toEqual([]);
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toHaveLength(1);
  });

  it('hot mode returns when urls are empty or no ids remain', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    await ingest({
      store,
      auth,
      querier,
      urls: [],
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
      eventIds: [NOTE_EVENT_ID],
    });
    expect(querier.calls).toHaveLength(0);
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
      eventIds: ['', ''],
    });
    expect(querier.calls).toHaveLength(0);
  });

  it('hot mode chunks event ids and includes since in the filter', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const querier = new RecordingQuerier();
    const ids = Array.from({ length: 21 }, (_, i) =>
      `${i.toString(16).padStart(2, '0')}`.repeat(32),
    );
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
      eventIds: ids,
      since: 1_700_000_000,
    });
    expect(querier.calls).toHaveLength(2);
    expect(querier.calls[0]?.filter).toEqual({
      kinds: [9735],
      '#e': ids.slice(0, 20),
      limit: 200,
      since: 1_700_000_000,
    });
    expect(querier.calls[1]?.filter).toEqual({
      kinds: [9735],
      '#e': ids.slice(20),
      limit: 200,
      since: 1_700_000_000,
    });
  });

  it('hot mode persists rejected/error when a receipt throws', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'hot-err',
      lightningAddress: 'hot-err@example.com',
    });
    const querier = new RecordingQuerier();
    querier.events = [
      {
        id: 'r-hot-err',
        pubkey: PROVIDER_PUBKEY,
        kind: 9735,
        tags: [
          ['e', NOTE_EVENT_ID],
          ['bolt11', 'lnbc-hot-err'],
        ],
      },
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ingest({
        store,
        auth,
        querier,
        urls: URLS,
        timeoutMs: 50,
        now: () => 1,
        fetchImpl: lnurlFetch(PROVIDER_PUBKEY),
        eventIds: [NOTE_EVENT_ID],
        verifyReceipt: () => {
          throw new Error('hot verify boom');
        },
      });
      const ingests = await store.listZapIngests(10);
      expect(ingests[0]?.outcome).toBe('rejected');
      expect(ingests[0]?.reason).toBe('error');
      const events = loggedEvents(warn);
      expect(events.some((row) => row['event'] === 'nostr.zap.rejected')).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('non-hot call with since adds it to every receipt filter', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await seedStore({
      store,
      auth,
      accountId: 'since-full',
      lightningAddress: 'since-full@example.com',
    });
    const querier = new RecordingQuerier();
    await ingest({
      store,
      auth,
      querier,
      urls: URLS,
      timeoutMs: 50,
      now: () => 1,
      fetchImpl: failFetch(),
      since: 1_234_567,
    });
    expect(querier.calls.length).toBeGreaterThan(0);
    for (const call of querier.calls) {
      const kinds = call.filter['kinds'];
      if (Array.isArray(kinds) && kinds.includes(9735)) {
        expect(call.filter['since']).toBe(1_234_567);
      }
    }
  });
});

describe('wallet-backed receipt ingest', () => {
  const NSEC = new Uint8Array(32).fill(0x11);
  const OWNER = '0209cb7d2b5d3df3a0ac4ef86cfcfa229ffa52b687d797274c8669cbd5235eccd5';
  const RECEIPT_PUBKEY = '5b70420d181375ab9972fcc465486a20833999ad1101e0f4332e832e41292619';
  const LNURL: LnurlServerConfig = {
    baseUrl: 'http://lnurl.internal:8080',
    publicBaseUrl: 'https://gifts.test',
    host: 'gifts.test',
  };

  /** Fake LNURL server on the internal URL; every other URL (spot price) answers 500. */
  function walletFetch(calls: string[]): FetchFn {
    return async (input, init) => {
      const url = String(input);
      calls.push(url);
      const prefix = `${LNURL.baseUrl}/.well-known/lnurlp/`;
      if (!url.startsWith(prefix)) {
        return new Response('{}', { status: 500 });
      }
      expect((init?.headers as Record<string, string>)['host']).toBe('gifts.test');
      const username = url.slice(prefix.length);
      return new Response(
        JSON.stringify({
          tag: 'payRequest',
          callback: `https://gifts.test/lnurlp/${username}/invoice`,
          metadata: '[]',
          minSendable: 1000,
          maxSendable: 10_000_000,
          allowsNostr: true,
          nostrPubkey: RECEIPT_PUBKEY,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
  }

  /** Create an account whose wallet key `OWNER` is verified under `username`. */
  async function walletAccount(auth: InMemoryAuthStore, id: string, username: string) {
    await auth.createAccount({
      id,
      linkingKey: null,
      role: 'basis',
      name: 'Wally',
      username,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor(id),
      createdAt: 1,
      rulesAgreedAt: null,
      walletRequired: true,
    });
    expect((await auth.claimSparkPubkey(id, OWNER))?.wrote).toBe(true);
    expect(await auth.markSparkPubkeyVerified(id, OWNER, username, 2)).toBe(true);
  }

  /** Signed receipt for `bolt11` from the receipt key derived for `receiverPubkey`. */
  function signedReceipt(
    bolt11: string,
    createdAt: number,
    receiverPubkey: string = OWNER,
  ): NostrEventFrame {
    const payer = generateSecretKey();
    const zapRequest = finalizeEvent(
      {
        kind: 9734,
        created_at: createdAt,
        content: '',
        tags: [
          ['p', 'cc'.repeat(32)],
          ['e', NOTE_EVENT_ID],
          ['relays', 'wss://relay.example'],
        ],
      },
      payer,
    );
    const built = buildZapReceipt({
      secretKey: zapReceiptSecretKey(NSEC, receiverPubkey),
      bolt11,
      zapRequestJson: JSON.stringify(zapRequest),
    });
    if (built === null) {
      throw new Error('expected a receipt');
    }
    return built.event as unknown as NostrEventFrame;
  }

  it('credits a forum receipt signed by the derived key once, resolving the signer internally', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await walletAccount(auth, 'acc-wallet-forum', 'wallet-forum');
    const messageId = await seedStore({
      store,
      auth,
      accountId: 'acc-wallet-forum',
      createAccount: false,
    });
    mockedDecode.mockReturnValue({ paymentHash: 'c1'.repeat(32), amountMsat: 21_000 });
    const calls: string[] = [];
    const args = {
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: URLS,
      timeoutMs: 50,
      now: () => 10,
      fetchImpl: walletFetch(calls),
      lnurlServer: LNURL,
    };
    const first = signedReceipt('lnbc-wallet-forum', 100);
    expect(first.pubkey).toBe(RECEIPT_PUBKEY);
    expect(await ingestZapReceipt(first, args)).toBe(true);
    expect((await store.getById(messageId))?.sats).toBe(21);
    expect(calls).toContain(`${LNURL.baseUrl}/.well-known/lnurlp/wallet-forum`);
    expect(calls.some((url) => url.includes('gifts.test'))).toBe(false);

    expect(await ingestZapReceipt(signedReceipt('lnbc-wallet-forum', 101), args)).toBe(false);
    expect((await store.getById(messageId))?.sats).toBe(21);
    const ingests = await store.listZapIngests(10);
    expect(ingests.filter((row) => row.outcome === 'indexed')).toHaveLength(1);
    expect(ingests.some((row) => row.outcome === 'rejected' && row.reason === 'settled')).toBe(
      true,
    );
  });

  it('resolves the signer of an address on the LNURL server host on every receipt, without the cache', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await walletAccount(auth, 'acc-wallet-nocache', 'wallet-nocache');
    await seedStore({ store, auth, accountId: 'acc-wallet-nocache', createAccount: false });
    const calls: string[] = [];
    const args = {
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: URLS,
      timeoutMs: 50,
      now: () => 10,
      fetchImpl: walletFetch(calls),
      lnurlServer: LNURL,
    };
    mockedDecode.mockReturnValue({ paymentHash: 'c3'.repeat(32), amountMsat: 21_000 });
    expect(await ingestZapReceipt(signedReceipt('lnbc-wallet-nocache-1', 100), args)).toBe(true);
    mockedDecode.mockReturnValue({ paymentHash: 'c4'.repeat(32), amountMsat: 21_000 });
    expect(await ingestZapReceipt(signedReceipt('lnbc-wallet-nocache-2', 101), args)).toBe(true);
    const doc = `${LNURL.baseUrl}/.well-known/lnurlp/wallet-nocache`;
    expect(calls.filter((url) => url === doc)).toHaveLength(2);
  });

  it('persists a rejected error row when an ingest step throws', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    mockedDecode.mockReturnValue(null);
    vi.spyOn(store, 'getByEventId').mockRejectedValue(new Error('boom'));
    const event: NostrEventFrame = {
      id: 'r-throw',
      pubkey: PROVIDER_PUBKEY,
      kind: 9735,
      tags: [['e', NOTE_EVENT_ID]],
    };
    expect(
      await ingestZapReceipt(event, {
        store,
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => 1,
        fetchImpl: failFetch(),
        verifyReceipt: () => true,
      }),
    ).toBe(false);
    const ingests = await store.listZapIngests(10);
    expect(ingests).toHaveLength(1);
    expect(ingests[0]).toMatchObject({
      receiptId: 'r-throw',
      outcome: 'rejected',
      reason: 'error',
      receiptPubkey: PROVIDER_PUBKEY,
    });
  });

  it('appends a conversation gift for a wallet-backed stored address', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    await walletAccount(auth, 'acc-wallet-pn', 'wallet-pn');
    const conversations = new InMemoryConversationStore();
    const thread = await conversations.openMemberMember(
      'acc-wallet-pn-payer',
      'acc-wallet-pn',
      new Date('2026-10-01T00:00:00.000Z'),
    );
    const giftId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const paymentHash = 'c2'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-wallet-pn',
      createdAt: new Date('2026-10-01T00:00:00.000Z'),
      messageId: 'm-wallet-pn-profile',
      payerAccountId: 'acc-wallet-pn-payer',
      authorAccountId: 'acc-wallet-pn',
      amountSats: 21,
      lightningAddress: 'wallet-pn@gifts.test',
      zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-wallet-pn',
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: thread.id,
      conversationMessageId: giftId,
    });
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    const calls: string[] = [];
    await ingestZapReceipt(signedReceipt('lnbc-wallet-pn', 100), {
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: URLS,
      timeoutMs: 50,
      now: () => Date.parse('2026-10-01T00:00:00.000Z'),
      fetchImpl: walletFetch(calls),
      conversations,
      lnurlServer: LNURL,
    });
    expect(calls).toContain(`${LNURL.baseUrl}/.well-known/lnurlp/wallet-pn`);
    expect(calls.some((url) => url.includes('gifts.test'))).toBe(false);
    const rows = await conversations.listMessages(thread.id, 10);
    expect(rows.map((row) => row.id)).toEqual([giftId]);
  });

  it('rejects a repayment receipt when the giver has no receiving address', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-noaddr-repay' });
    const giver = '33333333-3333-4333-8333-333333333333';
    await seedStore({
      store,
      auth,
      accountId: giver,
      lightningAddress: null,
      messageId: 'm-noaddr-giver',
      eventId: 'f0'.repeat(32),
    });
    const paymentHash = 'c4'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-noaddr-repay',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-noaddr-repay',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'gone@example.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-noaddr-repay',
      paymentHash,
      description: repaymentDescription(0, giver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    await ingestZapReceipt(signedReceipt('lnbc-noaddr-repay', 100), {
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: URLS,
      timeoutMs: 50,
      now: () => 5,
      fetchImpl: failFetch(),
      lnurlServer: LNURL,
    });
    expect(await store.listRepayments(messageId)).toEqual([]);
    expect((await store.listZapIngests(10))[0]).toMatchObject({
      outcome: 'rejected',
      reason: 'pubkey',
    });
  });

  it('records a repayment to a giver with a verified wallet', async () => {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const messageId = await seedStore({ store, auth, accountId: 'acc-wallet-repay' });
    const giver = '22222222-2222-4222-8222-222222222222';
    await walletAccount(auth, giver, 'wallet-giver');
    const paymentHash = 'c3'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-wallet-repay',
      createdAt: new Date(1),
      messageId,
      payerAccountId: 'acc-wallet-repay',
      authorAccountId: giver,
      amountSats: 21,
      lightningAddress: 'wallet-giver@gifts.test',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc-wallet-repay',
      paymentHash,
      description: repaymentDescription(0, giver),
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    });
    mockedDecode.mockReturnValue({ paymentHash, amountMsat: 21_000 });
    const calls: string[] = [];
    await ingestZapReceipt(signedReceipt('lnbc-wallet-repay', 100), {
      store,
      auth,
      querier: new RecordingQuerier(),
      urls: URLS,
      timeoutMs: 50,
      now: () => 5,
      fetchImpl: walletFetch(calls),
      lnurlServer: LNURL,
    });
    expect(calls).toContain(`${LNURL.baseUrl}/.well-known/lnurlp/wallet-giver`);
    expect(calls.some((url) => url.includes('gifts.test'))).toBe(false);
    expect((await store.getById(messageId))?.sats).toBe(0);
    expect(await store.listRepayments(messageId)).toEqual([
      { dayIndex: 0, recipientAccountId: giver, dueSats: 21, paidAt: new Date(5) },
    ]);
  });

  describe('a receipt the Spark invoice worker built after a wallet replacement', () => {
    const PAYMENT_HASH = 'd1'.repeat(32);
    const FOREIGN_KEY = `02${'9'.repeat(64)}`;
    const BILLED_AT = 10_000;
    const REPLACED_AT = 20_000;
    const NOW = 50_000;

    /**
     * The same rows behind a new store instance. Ingest decisions are remembered
     * per instance, so this one starts without any, like a restarted process.
     */
    function afterRestart(store: InMemoryMessageStore): MessageStore {
      return new Proxy(store, {
        get: (target, property) => {
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }

    /** A forum gift to the pinned account, billed before its wallet was replaced at `REPLACED_AT`. */
    async function giftSetup() {
      const store = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      await seedPinnedAccount(auth);
      await replacePinnedWallet(auth, REPLACED_AT);
      const messageId = await seedStore({
        store,
        auth,
        accountId: PINNED.accountId,
        createAccount: false,
      });
      await store.recordInvoiceAttempt({
        id: 'inv-replaced-gift',
        createdAt: new Date(BILLED_AT),
        messageId,
        payerAccountId: 'acc-replaced-payer',
        authorAccountId: PINNED.accountId,
        amountSats: 21,
        lightningAddress: `${RECOVERY_USERNAME}@gifts.test`,
        zapRequest: null,
        result: 'ok',
        httpStatus: 200,
        pr: 'lnbc-replaced-gift',
        paymentHash: PAYMENT_HASH,
        description: null,
        descriptionHash: null,
        isNip57Invoice: true,
        lnurlResponse: null,
      });
      mockedDecode.mockReturnValue({ paymentHash: PAYMENT_HASH, amountMsat: 21_000 });
      const args = {
        store,
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => NOW,
        fetchImpl: walletFetch([]),
        lnurlServer: LNURL,
      };
      const workerReceipt = {
        paymentHash: PAYMENT_HASH,
        receiverPubkey: PINNED.oldSparkPubkey,
        paidAt: null,
      };
      return { store, messageId, args, workerReceipt };
    }

    /** A repayment bill of `issuedAt` for the pinned giver, whose wallet was replaced at `REPLACED_AT`. */
    async function repaymentSetup(issuedAt: number) {
      const store = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      const messageId = await seedStore({ store, auth, accountId: 'acc-replaced-repay' });
      await seedPinnedAccount(auth);
      await replacePinnedWallet(auth, REPLACED_AT);
      await store.recordInvoiceAttempt({
        id: 'inv-replaced-repay',
        createdAt: new Date(issuedAt),
        messageId,
        payerAccountId: 'acc-replaced-repay',
        authorAccountId: PINNED.accountId,
        amountSats: 21,
        lightningAddress: `${RECOVERY_USERNAME}@gifts.test`,
        zapRequest: null,
        result: 'ok',
        httpStatus: 200,
        pr: 'lnbc-replaced-repay',
        paymentHash: PAYMENT_HASH,
        description: repaymentDescription(0, PINNED.accountId),
        descriptionHash: null,
        isNip57Invoice: true,
        lnurlResponse: null,
      });
      mockedDecode.mockReturnValue({ paymentHash: PAYMENT_HASH, amountMsat: 21_000 });
      const args = {
        store,
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => NOW,
        fetchImpl: walletFetch([]),
        lnurlServer: LNURL,
      };
      return { store, auth, messageId, args };
    }

    it('credits a repayment whose bill was issued before the replacement, once, at the time it was paid', async () => {
      const { store, messageId, args } = await repaymentSetup(BILLED_AT);
      const receipt = signedReceipt('lnbc-replaced-repay', 100, PINNED.oldSparkPubkey);
      const workerReceipt = {
        paymentHash: PAYMENT_HASH,
        receiverPubkey: PINNED.oldSparkPubkey,
        paidAt: new Date(30_000),
      };
      expect(await ingestZapReceipt(receipt, args, workerReceipt)).toBe(true);
      expect(await ingestZapReceipt(receipt, args, workerReceipt)).toBe(true);
      expect(await store.listRepayments(messageId)).toEqual([
        {
          dayIndex: 0,
          recipientAccountId: PINNED.accountId,
          dueSats: 21,
          paidAt: new Date(30_000),
        },
      ]);
      expect(await store.zapPaymentReceiptId(PAYMENT_HASH)).toBe(receipt.id);
    });

    it('credits a repayment once through the payment hash claim after a restart', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { store, messageId, args } = await repaymentSetup(BILLED_AT);
      const settle = vi.spyOn(store, 'settleRepaymentPaymentLocked');
      const receipt = signedReceipt('lnbc-replaced-repay', 100, PINNED.oldSparkPubkey);
      const receiptJson = JSON.stringify(receipt);
      const workerReceipt = {
        paymentHash: PAYMENT_HASH,
        receiverPubkey: PINNED.oldSparkPubkey,
        paidAt: new Date(30_000),
      };
      expect(await ingestZapReceipt(receipt, args, workerReceipt)).toBe(true);
      const credited = await store.listRepayments(messageId);
      expect(credited).toHaveLength(1);

      // The process ended before the row was marked settled: the worker builds the same event again.
      expect(
        await ingestZapReceipt(
          JSON.parse(receiptJson) as NostrEventFrame,
          { ...args, store: afterRestart(store) },
          { ...workerReceipt, paidAt: null },
        ),
      ).toBe(true);
      // The claim itself was asked both times, not the remembered decision.
      expect(settle).toHaveBeenCalledTimes(2);
      expect(await store.listRepayments(messageId)).toEqual(credited);

      // Another receipt for the same payment hash is refused by the claim.
      expect(
        await ingestZapReceipt(
          signedReceipt('lnbc-replaced-repay', 100, PINNED.oldSparkPubkey),
          { ...args, store: afterRestart(store) },
          workerReceipt,
        ),
      ).toBe(false);
      expect(settle).toHaveBeenCalledTimes(3);
      expect(loggedEvents(warn)).toContainEqual(
        expect.objectContaining({ event: 'nostr.zap.rejected', reason: 'settled' }),
      );
      expect(await store.listRepayments(messageId)).toEqual(credited);
      expect(await store.zapPaymentReceiptId(PAYMENT_HASH)).toBe(receipt.id);
      warn.mockRestore();
    });

    it('stores the current time for an unknown payment time and never a later one', async () => {
      for (const paidAt of [null, new Date(NOW + 1)]) {
        const { store, messageId, args } = await repaymentSetup(BILLED_AT);
        expect(
          await ingestZapReceipt(
            signedReceipt('lnbc-replaced-repay', 100, PINNED.oldSparkPubkey),
            args,
            { paymentHash: PAYMENT_HASH, receiverPubkey: PINNED.oldSparkPubkey, paidAt },
          ),
        ).toBe(true);
        expect((await store.listRepayments(messageId))[0]?.paidAt).toEqual(new Date(NOW));
      }
    });

    it('credits a receipt for the current wallet without asking the LNURL server', async () => {
      const { store, messageId, args } = await repaymentSetup(BILLED_AT);
      expect(
        await ingestZapReceipt(
          signedReceipt('lnbc-replaced-repay', 100, PINNED.newSparkPubkey),
          { ...args, fetchImpl: failFetch() },
          { paymentHash: PAYMENT_HASH, receiverPubkey: PINNED.newSparkPubkey, paidAt: null },
        ),
      ).toBe(true);
      expect(await store.listRepayments(messageId)).toHaveLength(1);
    });

    it('refuses a bill issued after the replacement, a foreign key, another payment, and a relay receipt', async () => {
      const own = {
        paymentHash: PAYMENT_HASH,
        receiverPubkey: PINNED.oldSparkPubkey,
        paidAt: null,
      };
      const cases = [
        { issuedAt: REPLACED_AT + 1, key: PINNED.oldSparkPubkey, workerReceipt: own },
        {
          issuedAt: BILLED_AT,
          key: FOREIGN_KEY,
          workerReceipt: { ...own, receiverPubkey: FOREIGN_KEY },
        },
        {
          issuedAt: BILLED_AT,
          key: PINNED.oldSparkPubkey,
          workerReceipt: { ...own, paymentHash: 'd2'.repeat(32) },
        },
        { issuedAt: BILLED_AT, key: PINNED.oldSparkPubkey, workerReceipt: undefined },
      ];
      for (const { issuedAt, key, workerReceipt } of cases) {
        const { store, messageId, args } = await repaymentSetup(issuedAt);
        const receipt = signedReceipt('lnbc-replaced-repay', 100, key);
        expect(await ingestZapReceipt(receipt, args, workerReceipt)).toBe(false);
        expect(await store.listRepayments(messageId)).toEqual([]);
        expect(await store.zapPaymentReceiptId(PAYMENT_HASH)).toBeUndefined();
        expect((await store.listZapIngests(10))[0]).toMatchObject({
          outcome: 'rejected',
          reason: 'pubkey',
        });
      }
    });

    it('credits a forum gift and refuses the same receipt from a relay', async () => {
      const { store, messageId, args, workerReceipt } = await giftSetup();
      const receipt = signedReceipt('lnbc-replaced-gift', 100, PINNED.oldSparkPubkey);
      expect(await ingestZapReceipt(receipt, args)).toBe(false);
      expect((await store.getById(messageId))?.sats).toBe(0);
      expect(await ingestZapReceipt(receipt, args, workerReceipt)).toBe(true);
      expect(await ingestZapReceipt(receipt, args, workerReceipt)).toBe(true);
      expect((await store.getById(messageId))?.sats).toBe(21);
    });

    it('credits a forum gift once through the payment hash claim after a restart', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { store, messageId, args, workerReceipt } = await giftSetup();
      const claim = vi.spyOn(store, 'claimZapPayment');
      const record = vi.spyOn(store, 'recordZapReceipt');
      const receipt = signedReceipt('lnbc-replaced-gift', 100, PINNED.oldSparkPubkey);
      const receiptJson = JSON.stringify(receipt);
      expect(await ingestZapReceipt(receipt, args, workerReceipt)).toBe(true);

      expect(
        await ingestZapReceipt(
          JSON.parse(receiptJson) as NostrEventFrame,
          { ...args, store: afterRestart(store) },
          workerReceipt,
        ),
      ).toBe(true);
      // Both guards were asked again: the claim holds this receipt, the receipt row exists.
      expect(claim).toHaveBeenCalledTimes(2);
      expect(record).toHaveBeenCalledTimes(2);
      expect((await store.listZapIngests(10)).map((row) => row.reason)).toContain('duplicate');
      expect((await store.getById(messageId))?.sats).toBe(21);

      expect(
        await ingestZapReceipt(
          signedReceipt('lnbc-replaced-gift', 100, PINNED.oldSparkPubkey),
          { ...args, store: afterRestart(store) },
          workerReceipt,
        ),
      ).toBe(false);
      expect(claim).toHaveBeenCalledTimes(3);
      expect(record).toHaveBeenCalledTimes(2);
      expect(loggedEvents(warn)).toContainEqual(
        expect.objectContaining({ event: 'nostr.zap.rejected', reason: 'settled' }),
      );
      expect((await store.getById(messageId))?.sats).toBe(21);
      expect(await store.zapPaymentReceiptId(PAYMENT_HASH)).toBe(receipt.id);
      warn.mockRestore();
    });

    it('reads the invoice of a forum gift again when the read before the provider check throws', async () => {
      // Reads 1 and 2 look for a conversation gift and a repayment.
      for (const { throwing, credited } of [
        { throwing: [3], credited: true },
        { throwing: [3, 4], credited: false },
      ]) {
        const { store, messageId, args, workerReceipt } = await giftSetup();
        const read = store.findOkInvoiceByPaymentHash.bind(store);
        let reads = 0;
        vi.spyOn(store, 'findOkInvoiceByPaymentHash').mockImplementation(async (paymentHash) => {
          reads += 1;
          if (throwing.includes(reads)) {
            throw new Error('lookup boom');
          }
          return read(paymentHash);
        });
        expect(
          await ingestZapReceipt(
            signedReceipt('lnbc-replaced-gift', 100, PINNED.oldSparkPubkey),
            args,
            workerReceipt,
          ),
        ).toBe(credited);
        expect((await store.getById(messageId))?.sats).toBe(credited ? 21 : 0);
        // Without the invoice the unchanged provider check decides, not an `error`.
        expect((await store.listZapIngests(10))[0]).toMatchObject(
          credited
            ? { outcome: 'indexed', reason: null }
            : { outcome: 'rejected', reason: 'pubkey' },
        );
      }
    });

    it('refuses a forum gift for the replaced wallet when no bill is stored', async () => {
      const store = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      await seedPinnedAccount(auth);
      await replacePinnedWallet(auth, REPLACED_AT);
      const messageId = await seedStore({
        store,
        auth,
        accountId: PINNED.accountId,
        createAccount: false,
      });
      mockedDecode.mockReturnValue({ paymentHash: PAYMENT_HASH, amountMsat: 21_000 });
      expect(
        await ingestZapReceipt(
          signedReceipt('lnbc-replaced-gift', 100, PINNED.oldSparkPubkey),
          {
            store,
            auth,
            querier: new RecordingQuerier(),
            urls: URLS,
            timeoutMs: 50,
            now: () => NOW,
            fetchImpl: walletFetch([]),
            lnurlServer: LNURL,
          },
          { paymentHash: PAYMENT_HASH, receiverPubkey: PINNED.oldSparkPubkey, paidAt: null },
        ),
      ).toBe(false);
      expect((await store.getById(messageId))?.sats).toBe(0);
    });

    it('credits a conversation gift and refuses the same receipt from a relay', async () => {
      const store = new InMemoryMessageStore();
      const auth = new InMemoryAuthStore();
      await seedPinnedAccount(auth);
      await replacePinnedWallet(auth, REPLACED_AT);
      const conversations = new InMemoryConversationStore();
      const thread = await conversations.openMemberMember(
        'acc-replaced-payer',
        PINNED.accountId,
        new Date(1),
      );
      const giftId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      await store.recordInvoiceAttempt({
        id: 'inv-replaced-pn',
        createdAt: new Date(BILLED_AT),
        messageId: 'm-replaced-pn-profile',
        payerAccountId: 'acc-replaced-payer',
        authorAccountId: PINNED.accountId,
        amountSats: 21,
        lightningAddress: `${RECOVERY_USERNAME}@gifts.test`,
        zapRequest: { tags: [['e', NOTE_EVENT_ID]], content: 'thanks' },
        result: 'ok',
        httpStatus: 200,
        pr: 'lnbc-replaced-pn',
        paymentHash: PAYMENT_HASH,
        description: null,
        descriptionHash: null,
        isNip57Invoice: true,
        lnurlResponse: null,
        conversationId: thread.id,
        conversationMessageId: giftId,
      });
      mockedDecode.mockReturnValue({ paymentHash: PAYMENT_HASH, amountMsat: 21_000 });
      const args = {
        store,
        auth,
        querier: new RecordingQuerier(),
        urls: URLS,
        timeoutMs: 50,
        now: () => NOW,
        fetchImpl: walletFetch([]),
        conversations,
        lnurlServer: LNURL,
      };
      const receipt = signedReceipt('lnbc-replaced-pn', 100, PINNED.oldSparkPubkey);
      expect(await ingestZapReceipt(receipt, args)).toBe(false);
      expect(await conversations.listMessages(thread.id, 10)).toEqual([]);
      expect(
        await ingestZapReceipt(receipt, args, {
          paymentHash: PAYMENT_HASH,
          receiverPubkey: PINNED.oldSparkPubkey,
          paidAt: null,
        }),
      ).toBe(true);
      expect((await conversations.listMessages(thread.id, 10)).map((row) => row.id)).toEqual([
        giftId,
      ]);
    });
  });
});

describe('platform-note compose fee picks the note limiter', () => {
  const PARENT = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const NESTED = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';

  /**
   * Fee note owned by the platform, a top-level parent with a nested reply,
   * and a payer `manual-payer` with a verified wallet and the given patch.
   */
  async function composeSetup(
    payerPatch: Partial<Account> = {},
  ): Promise<{ store: InMemoryMessageStore; auth: InMemoryAuthStore }> {
    const store = new InMemoryMessageStore();
    const auth = new InMemoryAuthStore();
    const feeId = await seedStore({
      store,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-message',
    });
    await store.create({
      id: PARENT,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: NESTED,
      accountId: 'manual-author',
      name: 'Ada',
      text: 'nested',
      createdAt: new Date('2026-08-28T00:00:01.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: PARENT,
    });
    const platform = await auth.getAccount('manual-author');
    await auth.updateAccount({ ...platform!, isPlatform: true, profileMessageId: feeId });
    await auth.createAccount({
      id: 'manual-payer',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      username: 'ada',
      walletRequired: true,
      forumLawsDismissed: false,
      location: null,
      viewKey: viewKeyFor('manual-payer'),
      createdAt: 2,
      rulesAgreedAt: 1,
    });
    await verifyWallet(auth, 'manual-payer', 'ada');
    const payer = await auth.getAccount('manual-payer');
    await auth.updateAccount({ ...payer!, ...payerPatch });
    return { store, auth };
  }

  async function settleCompose(args: {
    store: InMemoryMessageStore;
    auth: InMemoryAuthStore;
    content: string;
    seed: string;
    postLimiter: PostRateLimiter;
    replyLimiter: PostRateLimiter;
  }): Promise<void> {
    const preimage = args.seed.repeat(32);
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    await seedManualInvoice(args.store, paymentHash, {
      conversationId: null,
      zapRequest: { content: args.content },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await settleInvoiceManually({
      store: args.store,
      auth: args.auth,
      now: () => 1_800,
      paymentHash,
      note: 'compose fee',
      preimage,
      postLimiter: args.postLimiter,
      replyLimiter: args.replyLimiter,
    });
    warn.mockRestore();
    expect(result.ok).toBe(true);
  }

  function limiters(): {
    postLimiter: PostRateLimiter;
    replyLimiter: PostRateLimiter;
    post: MockInstance<PostRateLimiter['allow']>;
    reply: MockInstance<PostRateLimiter['allow']>;
  } {
    const postLimiter = new PostRateLimiter();
    const replyLimiter = new PostRateLimiter(REPLY_POST_CAPS);
    return {
      postLimiter,
      replyLimiter,
      post: vi.spyOn(postLimiter, 'allow'),
      reply: vi.spyOn(replyLimiter, 'allow'),
    };
  }

  it('counts a top-level compose against the top-level limiter only', async () => {
    const { store, auth } = await composeSetup();
    const l = limiters();
    await settleCompose({ store, auth, content: 'A new post', seed: 'a1', ...l });
    expect(l.post).toHaveBeenCalledTimes(1);
    expect(l.reply).not.toHaveBeenCalled();
    expect((await store.listLatest(20)).find((row) => row.text === 'A new post')?.parentId).toBe(
      null,
    );
  });

  it('counts a reply compose against the reply limiter only', async () => {
    const { store, auth } = await composeSetup();
    const l = limiters();
    await settleCompose({ store, auth, content: `inReplyTo:${PARENT}\nThanks`, seed: 'a2', ...l });
    expect(l.reply).toHaveBeenCalledTimes(1);
    expect(l.post).not.toHaveBeenCalled();
    const own = (await store.listReplies(PARENT)).filter((row) => row.accountId === 'manual-payer');
    expect(own.map((row) => row.text)).toEqual(['Thanks']);
  });

  it('counts a compose whose target is reset to top-level against the top-level limiter', async () => {
    const { store, auth } = await composeSetup();
    const l = limiters();
    await settleCompose({
      store,
      auth,
      content: `inReplyTo:${NESTED}\nUnnested`,
      seed: 'a3',
      ...l,
    });
    expect(l.post).toHaveBeenCalledTimes(1);
    expect(l.reply).not.toHaveBeenCalled();
    expect((await store.listLatest(20)).find((row) => row.text === 'Unnested')?.parentId).toBe(
      null,
    );
  });

  it('still creates a reply when the top-level budget is spent', async () => {
    const { store, auth } = await composeSetup();
    const l = limiters();
    expect(l.postLimiter.allow('manual-payer', 1_800)).toBe(true);
    await settleCompose({ store, auth, content: `inReplyTo:${PARENT}\nStill`, seed: 'a4', ...l });
    const own = (await store.listReplies(PARENT)).filter((row) => row.accountId === 'manual-payer');
    expect(own.map((row) => row.text)).toEqual(['Still']);
  });

  it('dequeues a reply compose the reply limiter refuses', async () => {
    const { store, auth } = await composeSetup();
    const l = limiters();
    expect(l.replyLimiter.allow('manual-payer', 1_800)).toBe(true);
    await settleCompose({ store, auth, content: `inReplyTo:${PARENT}\nRefused`, seed: 'a5', ...l });
    const own = (await store.listReplies(PARENT)).filter((row) => row.accountId === 'manual-payer');
    expect(own).toEqual([]);
  });

  it.each([
    ['founder', 'top-level', { role: 'founder' as const }],
    ['founder', 'reply', { role: 'founder' as const }],
    ['initiator', 'top-level', { role: 'initiator' as const }],
    ['initiator', 'reply', { role: 'initiator' as const }],
    ['software_developer', 'top-level', { role: 'software_developer' as const }],
    ['software_developer', 'reply', { role: 'software_developer' as const }],
  ])('lets a %s %s compose past a refusing limiter without asking it', async (_l, kind, patch) => {
    const { store, auth } = await composeSetup(patch);
    const l = limiters();
    l.post.mockReturnValue(false);
    l.reply.mockReturnValue(false);
    const content = kind === 'reply' ? `inReplyTo:${PARENT}\nExempt` : 'Exempt';
    await settleCompose({ store, auth, content, seed: 'b1', ...l });
    expect(l.post).not.toHaveBeenCalled();
    expect(l.reply).not.toHaveBeenCalled();
    const created = [...(await store.listLatest(20)), ...(await store.listReplies(PARENT))].find(
      (row) => row.text === 'Exempt' && row.accountId === 'manual-payer',
    );
    expect(created?.parentId ?? null).toBe(kind === 'reply' ? PARENT : null);
    l.post.mockRestore();
    l.reply.mockRestore();
    // Nothing was recorded for the exempt payer.
    expect(l.postLimiter.check('manual-payer', 1_800)).toBeNull();
    expect(l.replyLimiter.check('manual-payer', 1_800)).toBeNull();
  });

  it.each(['basis', 'verified', 'moderator', 'fond'] as const)(
    'still limits a compose by a %s payer',
    async (role) => {
      const { store, auth } = await composeSetup({ role });
      const l = limiters();
      expect(l.postLimiter.allow('manual-payer', 1_800)).toBe(true);
      await settleCompose({ store, auth, content: 'Limited', seed: 'c1', ...l });
      expect(l.post).toHaveBeenCalledTimes(2);
      const texts = (await store.listLatest(20)).map((row) => row.text);
      expect(texts).not.toContain('Limited');
    },
  );
});

/** Clock of the collecting-credit settlement tests. */
const CREDIT_NOW = Date.parse('2026-11-12T12:00:00.000Z');
/** A stored quote one minute old: fresh. */
const FRESH_SPOT_AS_OF = CREDIT_NOW - 60_000;
/** A stored quote exactly `FX_SPOT_MAX_AGE_MS` old: too old to price a gift. */
const STALE_SPOT_AS_OF = CREDIT_NOW - 600_000;

/** Stored-quote reader that returns one quote. */
function storedSpot(asOfMs: number, rates: SpotRates): Pick<FxSpotStore, 'latest'> {
  return {
    latest: async () => ({ asOf: new Date(asOfMs).toISOString(), source: 'test', rates }),
  };
}

/** Amounts with only a CHF figure. */
function chfOnly(chf: string): FiatAmounts {
  return { usd: null, chf, eur: null, php: null };
}

/** A CHF credit of 100.00 that is still collecting. */
async function createChfCredit(
  store: MessageStore,
  id: string,
  accountId = 'credit-author',
): Promise<void> {
  await store.create({
    id,
    accountId,
    name: 'Ada',
    text: 'loan',
    createdAt: new Date('2026-11-12T00:00:00.000Z'),
    hasPhoto: false,
    ...unsignedNostrDefaults(),
    goalSats: 100,
    goalRepayable: true,
    goalTermDays: 1,
    goalFundedAt: null,
    goalCurrency: 'CHF',
    goalAmount: '100.00',
  });
}

/** Reason of the rejected ingest row of one receipt (rows of one millisecond have no order). */
async function rejectionOf(store: MessageStore, receiptId: string): Promise<string | null> {
  const row = (await store.listZapIngests(100)).find(
    (ingest) => ingest.receiptId === receiptId && ingest.outcome === 'rejected',
  );
  return row?.reason ?? null;
}

/** One member gift through {@link indexZapReceipt}, without an invoice. */
function creditGift(
  store: MessageStore,
  args: {
    messageId: string;
    receiptId: string;
    paymentHash?: string;
    payer: string;
    sats: number;
    fiat?: FiatAmounts;
    unpinnedFiat?: FiatAmounts | null;
    fxSpot?: Pick<FxSpotStore, 'latest'>;
    /** Receipt `created_at` in seconds (the payment time); omitted → no frame. */
    createdAt?: number;
  },
): Promise<boolean> {
  return indexZapReceipt({
    store,
    messageId: args.messageId,
    receipt: { id: args.receiptId, pubkey: PROVIDER_PUBKEY, tags: [] },
    providerPubkey: PROVIDER_PUBKEY,
    amountSats: args.sats,
    payerAccountId: args.payer,
    now: () => CREDIT_NOW,
    ...(args.createdAt === undefined
      ? {}
      : {
          receiptEvent: {
            id: args.receiptId,
            pubkey: PROVIDER_PUBKEY,
            kind: 9735,
            tags: [],
            created_at: args.createdAt,
            content: '',
            sig: '',
          },
        }),
    ...(args.paymentHash === undefined ? {} : { paymentHash: args.paymentHash }),
    ...(args.fiat === undefined ? {} : { fiat: args.fiat }),
    ...(args.unpinnedFiat === undefined ? {} : { unpinnedFiat: args.unpinnedFiat }),
    ...(args.fxSpot === undefined ? {} : { fxSpot: args.fxSpot }),
  });
}

describe('gifts to a fiat credit that is still collecting', () => {
  it('does not store a gift without a pinned CHF amount, so it cannot split the plan of the others', async () => {
    // Review example: goal 100 CHF. A zaps without an invoice and the
    // settlement has no CHF amount; B and C give 50.00 CHF each. Stored with a
    // named giver and no CHF, A would make payerDebtUnits split the 100 by sat
    // weight (33.33 each). A is not stored while the credit collects.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(CREDIT_NOW);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const store = new InMemoryMessageStore();
      await createChfCredit(store, 'credit-split');
      // delta = null: the settlement spot fetch failed, and the stored quote is too old.
      await expect(
        creditGift(store, {
          messageId: 'credit-split',
          receiptId: 'r-split-a',
          paymentHash: 'a0'.repeat(32),
          payer: 'giver-a',
          sats: 50_000,
          unpinnedFiat: null,
          fxSpot: storedSpot(STALE_SPOT_AS_OF, { CHF: '100000' }),
        }),
      ).resolves.toBe(false);
      expect(await rejectionOf(store, 'r-split-a')).toBe('spot_unavailable');
      // chf = null: a USD snapshot without the CHF cross, and a fresh quote without a CHF rate.
      await expect(
        creditGift(store, {
          messageId: 'credit-split',
          receiptId: 'r-split-a2',
          paymentHash: 'a2'.repeat(32),
          payer: 'giver-a',
          sats: 50_000,
          unpinnedFiat: { usd: '55.00', chf: null, eur: null, php: null },
          fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '110000' }),
        }),
      ).resolves.toBe(false);
      expect(await rejectionOf(store, 'r-split-a2')).toBe('spot_unavailable');
      expect(loggedEvents(warn)).toContainEqual(
        expect.objectContaining({ event: 'nostr.zap.rejected', reason: 'spot_unavailable' }),
      );
      // Not stored, and the payment hashes stay free for a later settlement.
      expect(await store.getZapReceiptGift('r-split-a')).toBeUndefined();
      expect(await store.getZapReceiptGift('r-split-a2')).toBeUndefined();
      expect(await store.zapPaymentReceiptId('a0'.repeat(32))).toBeUndefined();
      expect(await store.zapPaymentReceiptId('a2'.repeat(32))).toBeUndefined();
      expect((await store.getById('credit-split'))?.sats).toBe(0);

      for (const [receiptId, paymentHash, payer] of [
        ['r-split-b', 'b0'.repeat(32), 'giver-b'],
        ['r-split-c', 'c0'.repeat(32), 'giver-c'],
      ] as const) {
        vi.setSystemTime(Date.now() + 1_000);
        await expect(
          creditGift(store, {
            messageId: 'credit-split',
            receiptId,
            paymentHash,
            payer,
            sats: 50_000,
            fiat: chfOnly('50.00'),
          }),
        ).resolves.toBe(true);
      }
      expect((await store.getById('credit-split'))?.goalFundedAt).toBeInstanceOf(Date);
      const plan = payerDebtUnits('CHF', '100.00', await store.listCreditPayers('credit-split'));
      expect(plan).toEqual([
        { accountId: 'giver-b', units: 5000n },
        { accountId: 'giver-c', units: 5000n },
      ]);

      // A's receipt comes again after the credit stopped collecting. It is
      // stored like a gift to any other note, past goal_funded_at, so it is no
      // giver of the plan and the plan of B and C does not change.
      vi.setSystemTime(Date.now() + 60_000);
      await expect(
        creditGift(store, {
          messageId: 'credit-split',
          receiptId: 'r-split-a',
          paymentHash: 'a0'.repeat(32),
          payer: 'giver-a',
          sats: 50_000,
          unpinnedFiat: null,
          fxSpot: storedSpot(STALE_SPOT_AS_OF, { CHF: '100000' }),
        }),
      ).resolves.toBe(true);
      expect((await store.getById('credit-split'))?.sats).toBe(150_000);
      const after = await store.listCreditPayers('credit-split');
      expect(payerDebtUnits('CHF', '100.00', after)).toEqual(plan);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('prices a gift without committed amounts at the fresh stored spot, rounded down', async () => {
    const store = new InMemoryMessageStore();
    await createChfCredit(store, 'credit-priced');
    // The settlement snapshot (99.99 USD) is not committed: the stored spot replaces it.
    await expect(
      creditGift(store, {
        messageId: 'credit-priced',
        receiptId: 'r-priced-a',
        paymentHash: 'd0'.repeat(32),
        payer: 'giver-a',
        sats: 50_000,
        unpinnedFiat: { usd: '99.99', chf: null, eur: null, php: null },
        fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '110000', CHF: '100000' }),
      }),
    ).resolves.toBe(true);
    expect(await store.listCreditPayers('credit-priced')).toEqual([
      { accountId: 'giver-a', sats: 50_000, usd: '55.00', chf: '50.00', eur: null, php: null },
    ]);
    await expect(
      creditGift(store, {
        messageId: 'credit-priced',
        receiptId: 'r-priced-b',
        paymentHash: 'd1'.repeat(32),
        payer: 'giver-b',
        sats: 50_000,
        fiat: chfOnly('50.00'),
      }),
    ).resolves.toBe(true);
    expect((await store.getById('credit-priced'))?.goalFundedAt).toBeInstanceOf(Date);
    const payers = await store.listCreditPayers('credit-priced');
    expect(payerDebtUnits('CHF', '100.00', payers)).toEqual([
      { accountId: 'giver-a', units: 5000n },
      { accountId: 'giver-b', units: 5000n },
    ]);
  });

  it('refuses committed amounts without CHF and keeps the settled and duplicate outcomes', async () => {
    const store = new InMemoryMessageStore();
    await createChfCredit(store, 'credit-committed');
    const fresh = storedSpot(FRESH_SPOT_AS_OF, { CHF: '100000' });
    // Committed amounts are never filled from a spot.
    await expect(
      creditGift(store, {
        messageId: 'credit-committed',
        receiptId: 'r-committed-usd',
        paymentHash: 'e0'.repeat(32),
        payer: 'giver-a',
        sats: 21,
        fiat: { usd: '0.21', chf: null, eur: null, php: null },
        fxSpot: fresh,
      }),
    ).resolves.toBe(false);
    expect(await rejectionOf(store, 'r-committed-usd')).toBe('credit_currency');
    expect(await store.zapPaymentReceiptId('e0'.repeat(32))).toBeUndefined();

    // A payment hash another receipt owns stays `settled`.
    await store.claimZapPayment('e1'.repeat(32), 'another-receipt', new Date(0));
    await expect(
      creditGift(store, {
        messageId: 'credit-committed',
        receiptId: 'r-committed-other',
        paymentHash: 'e1'.repeat(32),
        payer: 'giver-a',
        sats: 21,
        unpinnedFiat: null,
      }),
    ).resolves.toBe(false);
    expect(await rejectionOf(store, 'r-committed-other')).toBe('settled');

    // A hash this receipt claimed without storing it is still held to the rule.
    await store.claimZapPayment('e2'.repeat(32), 'r-committed-own', new Date(0));
    await expect(
      creditGift(store, {
        messageId: 'credit-committed',
        receiptId: 'r-committed-own',
        paymentHash: 'e2'.repeat(32),
        payer: 'giver-a',
        sats: 21,
        unpinnedFiat: null,
      }),
    ).resolves.toBe(false);
    expect(await rejectionOf(store, 'r-committed-own')).toBe('spot_unavailable');

    // A stored receipt that comes again stays a duplicate.
    const stored = {
      messageId: 'credit-committed',
      receiptId: 'r-committed-ok',
      paymentHash: 'e3'.repeat(32),
      payer: 'giver-a',
      sats: 21,
    };
    await expect(creditGift(store, { ...stored, fiat: chfOnly('0.02') })).resolves.toBe(true);
    await expect(creditGift(store, { ...stored, unpinnedFiat: null })).resolves.toBe(false);
    expect(await rejectionOf(store, 'r-committed-ok')).toBe('duplicate');
  });

  it('applies the rule without a payment hash, and skips it for a note it cannot find', async () => {
    const store = new InMemoryMessageStore();
    await createChfCredit(store, 'credit-unlocked');
    const gift = {
      messageId: 'credit-unlocked',
      receiptId: 'r-unlocked',
      payer: 'giver-a',
      sats: 21,
      unpinnedFiat: null,
    };
    await expect(creditGift(store, gift)).resolves.toBe(false);
    expect(await rejectionOf(store, 'r-unlocked')).toBe('spot_unavailable');
    expect(await store.getZapReceiptGift('r-unlocked')).toBeUndefined();
    await expect(
      creditGift(store, { ...gift, fxSpot: storedSpot(FRESH_SPOT_AS_OF, { CHF: '100000' }) }),
    ).resolves.toBe(true);
    expect(await store.listCreditPayers('credit-unlocked')).toEqual([
      { accountId: 'giver-a', sats: 21, usd: null, chf: '0.02', eur: null, php: null },
    ]);

    await expect(
      creditGift(store, {
        messageId: 'credit-missing',
        receiptId: 'r-missing',
        paymentHash: 'e4'.repeat(32),
        payer: 'giver-a',
        sats: 21,
        unpinnedFiat: null,
      }),
    ).resolves.toBe(true);
  });

  it('refuses a manual settle of an unpinned invoice even at a fresh spot, without claiming', async () => {
    const auth = new InMemoryAuthStore();
    const store = new InMemoryMessageStore();
    await seedStore({ store, auth, accountId: 'manual-author', messageId: 'manual-unused' });
    await createChfCredit(store, 'manual-message', 'manual-author');
    const paymentHash = 'f0'.repeat(32);
    await seedManualInvoice(store, paymentHash, { fiatPinned: false });
    const fetchImpl = vi.fn(async () => new Response('no', { status: 500 }));
    const settle = (
      fxSpot: Pick<FxSpotStore, 'latest'>,
    ): ReturnType<typeof settleInvoiceManually> =>
      settleInvoiceManually({
        store,
        auth,
        now: () => CREDIT_NOW,
        paymentHash,
        note: 'legacy unpinned gift',
        fetchImpl,
        fxSpot,
      });

    // Review example: the operator settles after the receipt window, so the
    // payment lies some time back. A quote fresh at the settle does not price it.
    const latest = vi.fn(async () => ({
      asOf: new Date(FRESH_SPOT_AS_OF).toISOString(),
      source: 'test',
      rates: { CHF: '100000' },
    }));
    for (const fxSpot of [storedSpot(STALE_SPOT_AS_OF, { CHF: '100000' }), { latest }]) {
      await expect(settle(fxSpot)).resolves.toEqual({ ok: false, reason: 'spot_unavailable' });
    }
    expect(latest).not.toHaveBeenCalled();
    expect(await store.zapPaymentReceiptId(paymentHash)).toBeUndefined();
    expect(
      await store.getZapReceiptGift(manualReceiptIdForPaymentHash(paymentHash)),
    ).toBeUndefined();
    expect((await store.getById('manual-message'))?.sats).toBe(0);
    expect(await store.listCreditPayers('manual-message')).toEqual([]);

    const pinnedStore = new InMemoryMessageStore();
    await createChfCredit(pinnedStore, 'manual-message', 'manual-author');
    const pinnedHash = 'f1'.repeat(32);
    await seedManualInvoice(pinnedStore, pinnedHash, {
      fiatPinned: true,
      amountUsd: '2.10',
      amountChf: null,
      amountEur: null,
      amountPhp: null,
    });
    await expect(
      settleInvoiceManually({
        store: pinnedStore,
        auth,
        now: () => CREDIT_NOW,
        paymentHash: pinnedHash,
        note: 'legacy pinned gift',
        fetchImpl,
        fxSpot: storedSpot(FRESH_SPOT_AS_OF, { CHF: '100000' }),
      }),
    ).resolves.toEqual({ ok: false, reason: 'credit_currency' });
    expect(await pinnedStore.zapPaymentReceiptId(pinnedHash)).toBeUndefined();
  });

  it('refuses a manual settle of an invoice pinned before the spot check, and keeps a checked one', async () => {
    const auth = new InMemoryAuthStore();
    const fetchImpl = vi.fn(async () => new Response('no', { status: 500 }));
    const fxSpot = storedSpot(FRESH_SPOT_AS_OF, { CHF: '100000' });
    const settle = (
      store: InMemoryMessageStore,
      paymentHash: string,
    ): ReturnType<typeof settleInvoiceManually> =>
      settleInvoiceManually({
        store,
        auth,
        now: () => CREDIT_NOW,
        paymentHash,
        note: 'n',
        fetchImpl,
        fxSpot,
      });

    // Checked at mint: its committed CHF counts as it is, not the 210.00 of the spot.
    const checkedStore = new InMemoryMessageStore();
    await seedStore({
      store: checkedStore,
      auth,
      accountId: 'manual-author',
      messageId: 'manual-unused',
    });
    await createChfCredit(checkedStore, 'manual-message', 'manual-author');
    const checkedHash = 'f2'.repeat(32);
    await seedManualInvoice(checkedStore, checkedHash, {
      fiatPinned: true,
      fiatSpotChecked: true,
      amountUsd: null,
      amountChf: '50.00',
      amountEur: null,
      amountPhp: null,
    });
    await expect(settle(checkedStore, checkedHash)).resolves.toMatchObject({ ok: true });
    expect(await checkedStore.listCreditPayers('manual-message')).toEqual([
      { accountId: 'manual-payer', sats: 210_000, usd: null, chf: '50.00', eur: null, php: null },
    ]);

    // Review example: minted before the check (fiat_spot_checked NULL), the payer
    // chose 999999.00 CHF. It neither funds the credit nor is priced again.
    const legacyStore = new InMemoryMessageStore();
    await createChfCredit(legacyStore, 'manual-message', 'manual-author');
    const legacyHash = 'f3'.repeat(32);
    await seedManualInvoice(legacyStore, legacyHash, {
      fiatPinned: true,
      amountUsd: null,
      amountChf: '999999.00',
      amountEur: null,
      amountPhp: null,
    });
    await expect(settle(legacyStore, legacyHash)).resolves.toEqual({
      ok: false,
      reason: 'fiat_unchecked',
    });
    expect(await legacyStore.zapPaymentReceiptId(legacyHash)).toBeUndefined();
    const legacyNote = await legacyStore.getById('manual-message');
    expect(legacyNote?.sats).toBe(0);
    expect(legacyNote?.goalFundedAt ?? null).toBeNull();
    expect(await legacyStore.listCreditPayers('manual-message')).toEqual([]);
  });

  it('resumes a stored manual receipt on a collecting credit only with a checked pin', async () => {
    const auth = new InMemoryAuthStore();
    // The settle-time Coinbase spot would snapshot 210000 sats at 210.00 USD.
    const fetchImpl = vi.fn(async () => Response.json({ data: { amount: '100000' } }));
    const fxSpot = storedSpot(FRESH_SPOT_AS_OF, { USD: '100000', CHF: '100000' });
    interface Resumed {
      store: InMemoryMessageStore;
      result: Awaited<ReturnType<typeof settleInvoiceManually>>;
    }
    const resume = async (
      overrides: Partial<MessageInvoiceAttempt>,
      paymentHash: string,
    ): Promise<Resumed> => {
      const store = new InMemoryMessageStore();
      await seedStore({ store, auth, accountId: 'manual-author', messageId: 'manual-unused' });
      await createChfCredit(store, 'manual-message', 'manual-author');
      await seedManualInvoice(store, paymentHash, overrides);
      // Legacy partial state: receipt credited, payer and ingest row missing.
      await store.recordZapReceipt(
        manualReceiptIdForPaymentHash(paymentHash),
        'manual-message',
        210_000,
        null,
      );
      const result = await settleInvoiceManually({
        store,
        auth,
        now: () => CREDIT_NOW,
        paymentHash,
        note: 'restore missing ingest',
        fetchImpl,
        fxSpot,
      });
      return { store, result };
    };

    // Review example: a pin the server never checked (999999.00 CHF chosen by
    // the payer) and an unpinned invoice (only the settle-time spot) give the
    // giver no amount. Their resume is refused and writes nothing: no claim,
    // no payer, no ingest row that `listCreditPayers` would read.
    const refusals: [Partial<MessageInvoiceAttempt>, string, string][] = [
      [
        {
          fiatPinned: true,
          amountUsd: null,
          amountChf: '999999.00',
          amountEur: null,
          amountPhp: null,
        },
        'f7'.repeat(32),
        'fiat_unchecked',
      ],
      [{ fiatPinned: false }, 'f8'.repeat(32), 'spot_unavailable'],
      [
        {
          fiatPinned: true,
          fiatSpotChecked: true,
          amountUsd: '2.10',
          amountChf: null,
          amountEur: null,
          amountPhp: null,
        },
        'f9'.repeat(32),
        'credit_currency',
      ],
    ];
    for (const [overrides, paymentHash, reason] of refusals) {
      const { store, result } = await resume(overrides, paymentHash);
      expect(result).toEqual({ ok: false, reason });
      const receiptId = manualReceiptIdForPaymentHash(paymentHash);
      expect(await store.zapPaymentReceiptId(paymentHash)).toBeUndefined();
      expect(await store.getZapReceiptGift(receiptId)).toMatchObject({ payerAccountId: null });
      expect(await store.listIndexedZapIngests()).toEqual([]);
      expect(await store.listCreditPayers('manual-message')).toEqual([]);
    }

    // Checked at mint: the row gets the committed CHF, not the 210.00 of the spot.
    const checkedHash = 'fa'.repeat(32);
    const { store, result } = await resume(
      {
        fiatPinned: true,
        fiatSpotChecked: true,
        amountUsd: null,
        amountChf: '50.00',
        amountEur: null,
        amountPhp: null,
      },
      checkedHash,
    );
    expect(result).toMatchObject({ ok: true, resumed: true });
    expect(await store.listIndexedZapIngests()).toEqual([
      expect.objectContaining({
        receiptId: manualReceiptIdForPaymentHash(checkedHash),
        amountUsd: null,
        amountChf: '50.00',
      }),
    ]);
    expect(await store.listCreditPayers('manual-message')).toEqual([
      { accountId: 'manual-payer', sats: 210_000, usd: null, chf: '50.00', eur: null, php: null },
    ]);
  });

  it('does not count a receipt of an invoice pinned before the spot check while the credit collects', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(CREDIT_NOW);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const store = new InMemoryMessageStore();
      await createChfCredit(store, 'credit-legacy');
      const legacyHash = 'f4'.repeat(32);
      await store.recordInvoiceAttempt({
        id: 'inv-legacy',
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        messageId: 'credit-legacy',
        payerAccountId: 'legacy-payer',
        authorAccountId: 'credit-author',
        amountSats: 1,
        lightningAddress: null,
        zapRequest: null,
        result: 'ok',
        httpStatus: 200,
        pr: 'lnbc-legacy',
        paymentHash: legacyHash,
        description: null,
        descriptionHash: null,
        isNip57Invoice: true,
        lnurlResponse: null,
        fiatPinned: true,
        amountUsd: null,
        amountChf: '999999.00',
        amountEur: null,
        amountPhp: null,
      });
      const ingest = (): Promise<boolean> =>
        indexZapReceipt({
          store,
          messageId: 'credit-legacy',
          receipt: { id: 'r-legacy', pubkey: PROVIDER_PUBKEY, tags: [] },
          providerPubkey: PROVIDER_PUBKEY,
          amountSats: 1,
          now: () => Date.now(),
          paymentHash: legacyHash,
          unpinnedFiat: null,
          fxSpot: storedSpot(FRESH_SPOT_AS_OF, { CHF: '100000' }),
          rereadInvoice: true,
        });

      await expect(ingest()).resolves.toBe(false);
      expect(await rejectionOf(store, 'r-legacy')).toBe('fiat_unchecked');
      expect(loggedEvents(warn)).toContainEqual(
        expect.objectContaining({ event: 'nostr.zap.rejected', reason: 'fiat_unchecked' }),
      );
      expect(await store.getZapReceiptGift('r-legacy')).toBeUndefined();
      expect(await store.zapPaymentReceiptId(legacyHash)).toBeUndefined();
      expect((await store.getById('credit-legacy'))?.goalFundedAt ?? null).toBeNull();

      // A checked gift funds the credit; the late receipt is then stored like
      // a gift to any other note, past goal_funded_at, so it is no giver.
      vi.setSystemTime(Date.now() + 1_000);
      await expect(
        creditGift(store, {
          messageId: 'credit-legacy',
          receiptId: 'r-legacy-giver',
          paymentHash: 'f5'.repeat(32),
          payer: 'giver-b',
          sats: 100_000,
          fiat: chfOnly('100.00'),
        }),
      ).resolves.toBe(true);
      expect((await store.getById('credit-legacy'))?.goalFundedAt).toBeInstanceOf(Date);
      vi.setSystemTime(Date.now() + 60_000);
      await expect(ingest()).resolves.toBe(true);
      expect(await store.zapPaymentReceiptId(legacyHash)).toBe('r-legacy');
      const payers = await store.listCreditPayers('credit-legacy');
      expect(payerDebtUnits('CHF', '100.00', payers)).toEqual([
        { accountId: 'giver-b', units: 10_000n },
      ]);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('prices a gift without committed amounts only at a spot within 10 minutes of its payment', async () => {
    const store = new InMemoryMessageStore();
    await createChfCredit(store, 'credit-paid-at');
    // The receipt says it was paid an hour before this pass.
    const paidAtMs = CREDIT_NOW - 3_600_000;
    const late = {
      messageId: 'credit-paid-at',
      receiptId: 'r-paid-late',
      paymentHash: 'a5'.repeat(32),
      payer: 'giver-a',
      sats: 50_000,
      unpinnedFiat: null,
      createdAt: paidAtMs / 1000,
    };
    const rates = { CHF: '100000' };
    // Fresh for this pass, but 59 minutes after the payment: a later spot.
    await expect(
      creditGift(store, { ...late, fxSpot: storedSpot(FRESH_SPOT_AS_OF, rates) }),
    ).resolves.toBe(false);
    expect(await rejectionOf(store, 'r-paid-late')).toBe('spot_unavailable');
    // Exactly the window after or before the payment is outside it.
    for (const asOfMs of [paidAtMs + 600_000, paidAtMs - 600_000]) {
      await expect(creditGift(store, { ...late, fxSpot: storedSpot(asOfMs, rates) })).resolves.toBe(
        false,
      );
    }
    expect(await store.getZapReceiptGift('r-paid-late')).toBeUndefined();
    expect(await store.zapPaymentReceiptId('a5'.repeat(32))).toBeUndefined();
    expect((await store.getById('credit-paid-at'))?.sats).toBe(0);
    // A quote taken just inside the window prices it, although this pass runs
    // 50 minutes after that quote.
    await expect(
      creditGift(store, { ...late, fxSpot: storedSpot(paidAtMs + 599_000, rates) }),
    ).resolves.toBe(true);

    // A created_at after the ingest clock counts as paid now; so does a frame
    // without a usable created_at.
    const small = {
      messageId: 'credit-paid-at',
      sats: 21,
      unpinnedFiat: null,
      fxSpot: storedSpot(FRESH_SPOT_AS_OF, rates),
    };
    await expect(
      creditGift(store, {
        ...small,
        receiptId: 'r-paid-future',
        paymentHash: 'a6'.repeat(32),
        payer: 'giver-b',
        createdAt: (CREDIT_NOW + 3_600_000) / 1000,
      }),
    ).resolves.toBe(true);
    await expect(
      creditGift(store, {
        ...small,
        receiptId: 'r-paid-nan',
        paymentHash: 'a7'.repeat(32),
        payer: 'giver-c',
        createdAt: Number.NaN,
      }),
    ).resolves.toBe(true);
    const payers = await store.listCreditPayers('credit-paid-at');
    expect(payers).toHaveLength(3);
    expect(payers).toEqual(
      expect.arrayContaining([
        { accountId: 'giver-a', sats: 50_000, usd: null, chf: '50.00', eur: null, php: null },
        { accountId: 'giver-b', sats: 21, usd: null, chf: '0.02', eur: null, php: null },
        { accountId: 'giver-c', sats: 21, usd: null, chf: '0.02', eur: null, php: null },
      ]),
    );

    // A quote that cannot be read, is missing, or has no readable asOf prices nothing.
    const unreadable: Pick<FxSpotStore, 'latest'>[] = [
      {
        latest: async () => {
          throw new Error('spot store down');
        },
      },
      { latest: async () => null },
      { latest: async () => ({ asOf: 'not a time', source: 'test', rates }) },
    ];
    for (const [index, fxSpot] of unreadable.entries()) {
      const receiptId = `r-unreadable-${String(index)}`;
      await expect(
        creditGift(store, {
          ...small,
          receiptId,
          paymentHash: `b${String(index)}`.repeat(32),
          payer: 'giver-d',
          fxSpot,
        }),
      ).resolves.toBe(false);
      expect(await rejectionOf(store, receiptId)).toBe('spot_unavailable');
    }
  });

  it('holds the Postgres store to the same rule', async () => {
    const creditId = '11111111-1111-4111-8111-111111111111';
    /** Payment hash of an unpinned `ok` invoice the manual settle reads. */
    const manualHash = 'f6'.repeat(32);
    /** Payment hash of an `ok` invoice pinned unchecked whose manual receipt is stored without ingest row. */
    const resumedHash = 'fb'.repeat(32);
    class RoutedSql implements SqlClient {
      readonly statements: { text: string; params: readonly unknown[] }[] = [];

      query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
        this.statements.push({ text, params });
        if (text.includes('FROM message_invoice') && params[0] === resumedHash) {
          return Promise.resolve([
            {
              id: 'inv-pg-resumed',
              created_at: new Date('2026-11-01T00:00:00.000Z'),
              message_id: creditId,
              payer_account_id: 'giver-a',
              author_account_id: 'credit-author',
              amount_sats: '21',
              lightning_address: null,
              zap_request: null,
              result: 'ok',
              http_status: 200,
              pr: 'lnbc-pg-resumed',
              payment_hash: resumedHash,
              description: null,
              description_hash: null,
              is_nip57_invoice: true,
              lnurl_response: null,
              conversation_id: null,
              conversation_message_id: null,
              fiat_pinned: true,
              fiat_usd: null,
              fiat_chf: '999999.00',
              fiat_eur: null,
              fiat_php: null,
              heart: false,
              fiat_spot_checked: null,
            },
          ] as T[]);
        }
        if (
          text.includes('FROM nostr_zap_receipt') &&
          text.includes('gift_reply_id, comment') &&
          params[0] === manualReceiptIdForPaymentHash(resumedHash)
        ) {
          return Promise.resolve([
            {
              event_id: params[0],
              message_id: creditId,
              sats: '21',
              payer_account_id: null,
              payer_pubkey: null,
              zap_request_id: null,
              gift_reply_id: null,
              comment: null,
            },
          ] as T[]);
        }
        if (text.includes('FROM message_invoice') && params[0] === manualHash) {
          return Promise.resolve([
            {
              id: 'inv-pg-manual',
              created_at: new Date('2026-11-01T00:00:00.000Z'),
              message_id: creditId,
              payer_account_id: 'giver-a',
              author_account_id: 'credit-author',
              amount_sats: '21',
              lightning_address: null,
              zap_request: null,
              result: 'ok',
              http_status: 200,
              pr: 'lnbc-pg-manual',
              payment_hash: manualHash,
              description: null,
              description_hash: null,
              is_nip57_invoice: true,
              lnurl_response: null,
              conversation_id: null,
              conversation_message_id: null,
              fiat_pinned: false,
              fiat_usd: null,
              fiat_chf: null,
              fiat_eur: null,
              fiat_php: null,
              heart: false,
              fiat_spot_checked: null,
            },
          ] as T[]);
        }
        if (text.includes('FROM message WHERE id = $1')) {
          return Promise.resolve([
            {
              id: creditId,
              account_id: 'credit-author',
              name: 'Ada',
              text: 'loan',
              created_at: new Date('2026-11-12T00:00:00.000Z'),
              has_photo: false,
              sats: '0',
              goal_sats: '100',
              goal_repayable: true,
              goal_term_days: 1,
              goal_funded_at: null,
              goal_currency: 'CHF',
              goal_amount: '100.00',
              goal_amount_text: '100.00',
            },
          ] as T[]);
        }
        if (text.includes('INSERT INTO nostr_zap_payment')) {
          return Promise.resolve([{ receipt_event_id: params[1] }] as T[]);
        }
        if (text.includes('INSERT INTO nostr_zap_receipt')) {
          return Promise.resolve([{ event_id: params[0] }] as T[]);
        }
        return Promise.resolve([]);
      }

      execute(text: string, params: readonly unknown[] = []): Promise<void> {
        this.statements.push({ text, params });
        return Promise.resolve();
      }
    }
    const gift = {
      messageId: creditId,
      payer: 'giver-a',
      sats: 21,
      unpinnedFiat: { usd: '0.21', chf: null, eur: null, php: null },
    };

    const refusedSql = new RoutedSql();
    await expect(
      creditGift(new PostgresMessageStore(refusedSql), {
        ...gift,
        receiptId: 'r-pg-refused',
        paymentHash: 'f2'.repeat(32),
        fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '100000' }),
      }),
    ).resolves.toBe(false);
    const refusedTexts = refusedSql.statements.map((statement) => statement.text);
    expect(refusedTexts.some((text) => text.includes('INSERT INTO nostr_zap_payment'))).toBe(false);
    expect(refusedTexts.some((text) => text.includes('INSERT INTO nostr_zap_receipt'))).toBe(false);
    const rejected = refusedSql.statements.find((statement) =>
      statement.text.includes('INSERT INTO nostr_zap_ingest'),
    );
    expect(rejected?.params.slice(5, 7)).toEqual(['rejected', 'spot_unavailable']);

    const pricedSql = new RoutedSql();
    await expect(
      creditGift(new PostgresMessageStore(pricedSql), {
        ...gift,
        receiptId: 'r-pg-priced',
        paymentHash: 'f3'.repeat(32),
        fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '100000', CHF: '100000' }),
      }),
    ).resolves.toBe(true);
    const stored = pricedSql.statements.find((statement) =>
      statement.text.includes('INSERT INTO nostr_zap_receipt'),
    );
    // The note delta ($4..$7) and the giver's indexed amounts ($20..$23).
    expect(stored?.params.slice(3, 7)).toEqual(['0.02', '0.02', null, null]);
    expect(stored?.params.slice(19, 23)).toEqual(['0.02', '0.02', null, null]);

    // Paid an hour before this pass: a quote fresh now is a later spot, one
    // just after the payment prices it.
    const paidAtMs = CREDIT_NOW - 3_600_000;
    const lateSql = new RoutedSql();
    await expect(
      creditGift(new PostgresMessageStore(lateSql), {
        ...gift,
        receiptId: 'r-pg-late',
        paymentHash: 'f4'.repeat(32),
        createdAt: paidAtMs / 1000,
        fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '100000', CHF: '100000' }),
      }),
    ).resolves.toBe(false);
    const lateTexts = lateSql.statements.map((statement) => statement.text);
    expect(lateTexts.some((text) => text.includes('INSERT INTO nostr_zap_payment'))).toBe(false);
    expect(lateTexts.some((text) => text.includes('INSERT INTO nostr_zap_receipt'))).toBe(false);
    const lateRejected = lateSql.statements.find((statement) =>
      statement.text.includes('INSERT INTO nostr_zap_ingest'),
    );
    expect(lateRejected?.params.slice(5, 7)).toEqual(['rejected', 'spot_unavailable']);

    const nearSql = new RoutedSql();
    await expect(
      creditGift(new PostgresMessageStore(nearSql), {
        ...gift,
        receiptId: 'r-pg-near',
        paymentHash: 'f5'.repeat(32),
        createdAt: paidAtMs / 1000,
        fxSpot: storedSpot(paidAtMs + 120_000, { USD: '100000', CHF: '100000' }),
      }),
    ).resolves.toBe(true);
    const nearStored = nearSql.statements.find((statement) =>
      statement.text.includes('INSERT INTO nostr_zap_receipt'),
    );
    expect(nearStored?.params.slice(3, 7)).toEqual(['0.02', '0.02', null, null]);

    // A manual settle of an unpinned invoice is refused even with a fresh
    // quote, and writes no claim, receipt, or ingest row.
    const manualSql = new RoutedSql();
    await expect(
      settleInvoiceManually({
        store: new PostgresMessageStore(manualSql),
        auth: new InMemoryAuthStore(),
        now: () => CREDIT_NOW,
        paymentHash: manualHash,
        note: 'legacy unpinned gift',
        fetchImpl: vi.fn(async () => new Response('no', { status: 500 })),
        fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '100000', CHF: '100000' }),
      }),
    ).resolves.toEqual({ ok: false, reason: 'spot_unavailable' });
    const manualTexts = manualSql.statements.map((statement) => statement.text);
    expect(manualTexts.some((text) => text.includes('FROM message_invoice'))).toBe(true);
    expect(manualTexts.some((text) => text.includes('INSERT INTO nostr_zap_payment'))).toBe(false);
    expect(manualTexts.some((text) => text.includes('INSERT INTO nostr_zap_receipt'))).toBe(false);
    expect(manualTexts.some((text) => text.includes('INSERT INTO nostr_zap_ingest'))).toBe(false);

    // A resume of a stored manual receipt whose invoice is pinned unchecked is
    // refused as well: no claim, no payer, and no ingest row carrying the
    // payer's 999999.00 CHF as the giver's amount.
    const resumedSql = new RoutedSql();
    await expect(
      settleInvoiceManually({
        store: new PostgresMessageStore(resumedSql),
        auth: new InMemoryAuthStore(),
        now: () => CREDIT_NOW,
        paymentHash: resumedHash,
        note: 'restore missing ingest',
        fetchImpl: vi.fn(async () => new Response('no', { status: 500 })),
        fxSpot: storedSpot(FRESH_SPOT_AS_OF, { USD: '100000', CHF: '100000' }),
      }),
    ).resolves.toEqual({ ok: false, reason: 'fiat_unchecked' });
    const resumedTexts = resumedSql.statements.map((statement) => statement.text);
    expect(resumedTexts.some((text) => text.includes('gift_reply_id, comment'))).toBe(true);
    expect(resumedTexts.some((text) => text.includes('INSERT INTO nostr_zap_payment'))).toBe(false);
    expect(resumedTexts.some((text) => text.includes('UPDATE nostr_zap_receipt'))).toBe(false);
    expect(resumedTexts.some((text) => text.includes('INSERT INTO nostr_zap_ingest'))).toBe(false);
  });
});
