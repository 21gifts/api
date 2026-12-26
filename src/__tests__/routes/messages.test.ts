import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hono } from 'hono';
import type { FxSpotQuote } from '@/lib/fx-spot';
import { InMemoryAuthStore, type Account } from '@/lib/auth/store';
import {
  InMemoryMessageStore,
  type MessageInvoiceAttempt,
  type MessageStore,
} from '@/lib/message-store';
import { InMemoryNotificationStore } from '@/lib/notification-store';
import {
  MESSAGE_MAX_LENGTH,
  type MessageRow,
  decodeMessageFeedCursor,
  encodeMessageFeedCursor,
  truncatePubkeyDisplay,
  unsignedNostrDefaults,
} from '@/lib/message';
import {
  HeartRateLimiter,
  InvoiceRateLimiter,
  PostRateLimiter,
  REPLY_POST_CAPS,
} from '@/lib/nostr/rate-limit';
import { FUNDING_REQUIRED_FROM_UTC } from '@/lib/funding';
import { InMemoryFundingStore } from '@/lib/funding-store';
import { messagesRoutes, type MessagesRouteDeps } from '@/routes/messages';
import { InMemorySparkInvoiceStore } from '@/lib/spark-invoice-store';
import { storeRecoveryShare } from '@/__tests__/helpers/recovery';
import {
  BOLT11,
  BOLT11_250K,
  BOLT11_PAYMENT_HASH,
  LNURL_SERVER,
  allInternal,
  createWalletAccount,
  walletLnurlFetch,
  type SeenRequest,
} from '@/__tests__/helpers/wallet-lnurl';
import { parseNostrKek } from '@/lib/nostr/kek';
import { ensureAccountNostrKey } from '@/lib/nostr/keys';
import { RecordingPublisher } from '@/lib/nostr/publish';
import { resolveZapRelays } from '@/lib/nostr/relays';
import { InMemoryPushStore } from '@/lib/push-store';
import { InMemoryShopIdentityStore, shopNpub, type ShopIdentityStore } from '@/lib/shop-identity';
import { runOcpPlaceOutboxPass } from '@/lib/ocp-outbox';
import type { MapPush } from '@/lib/ocp-place';
import { removeForumVideo, resolveMediaDir, videoFilePath } from '@/lib/video';
import { seededOperatorLogin } from '@/__tests__/helpers/operator-key-token';

const OP_KEYS = await seededOperatorLogin();
const OP_READ = OP_KEYS.tokens.read;

function parsedEvents(warn: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((call) => call[0])
    .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
    .map((arg) => JSON.parse(arg) as Record<string, unknown>);
}

/** Fake BOLT11s are not NIP-57; spy `isNip57Invoice` true for HTTP 200 invoice paths. */
async function withNip57True<T>(run: () => Promise<T>): Promise<T> {
  const bolt11 = await import('@/lib/bolt11');
  const nip57Spy = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
  try {
    return await run();
  } finally {
    nip57Spy.mockRestore();
  }
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
});

const now = (): number => 1_700_000_000_000;
const AUTH = { authorization: 'Bearer tok' };
const LINKING_KEY = `02${'a'.repeat(64)}`;

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const JPEG_B64 = Buffer.from(JPEG_BYTES).toString('base64');
const JPEG2_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0x00]);
const JPEG2_B64 = Buffer.from(JPEG2_BYTES).toString('base64');
const JPEG3_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0x01]);
const JPEG3_B64 = Buffer.from(JPEG3_BYTES).toString('base64');

function admittedFunding(accountId = 'acc'): InMemoryFundingStore {
  return new InMemoryFundingStore([
    {
      accountId,
      status: 'admitted',
      appliedAt: 1,
      decidedAt: 1,
      decidedBy: 'staff',
      trialUtcDate: null,
      admittedAt: 1,
      note: null,
    },
  ]);
}

function mount(
  authStore: InMemoryAuthStore,
  store: MessageStore = new InMemoryMessageStore(),
  routeDeps: Partial<MessagesRouteDeps> = {},
): Hono {
  return new Hono().route(
    '/messages',
    messagesRoutes({
      store,
      authStore,
      now,
      postLimiter: new PostRateLimiter(),
      replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
      invoiceLimiter: new InvoiceRateLimiter(),
      ...routeDeps,
    }),
  );
}

/** A store with a signed-in account `acc` reachable via session `tok`. */
async function seededStore(): Promise<InMemoryAuthStore> {
  const store = new InMemoryAuthStore();
  await store.createAccount({
    id: 'acc',
    linkingKey: LINKING_KEY,
    role: 'basis',
    name: null,
    forumLawsDismissed: false,
    location: null,
    viewKey: 'a'.repeat(64),
    createdAt: 1_000_000,
    rulesAgreedAt: null,
    walletRequired: true,
  });
  await store.createSession({ token: 'tok', accountId: 'acc', createdAt: now() });
  return store;
}

async function namedStore(name: string): Promise<InMemoryAuthStore> {
  const store = await seededStore();
  const existing = await store.getAccount('acc');
  expect(existing).toBeDefined();
  if (existing === undefined) {
    throw new Error('expected account');
  }
  await store.updateAccount({
    ...existing,
    role: 'verified',
    name,
    username: (() => {
      const slug = name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-');
      return slug === '' ? null : slug;
    })(),
    rulesAgreedAt: now(),
  });
  if (((await store.getAccount('acc'))?.username ?? null) !== null) {
    await verifyWallet(store, 'acc');
  }
  return store;
}

/** Distinct wallet identity key per account id (66 hex). */
function walletKeyFor(id: string): string {
  return `02${createHash('sha256').update(id).digest('hex')}`;
}

/**
 * Give an existing account (created with `walletRequired: true` and a
 * username) a verified in-app wallet, its only receiving address
 * (`<username>@example.test` with {@link LNURL_SERVER}).
 */
async function verifyWallet(store: InMemoryAuthStore, id: string): Promise<void> {
  const existing = await store.getAccount(id);
  const username = existing?.username?.trim().toLowerCase() ?? '';
  await store.claimSparkPubkey(id, walletKeyFor(id));
  if (!(await store.markSparkPubkeyVerified(id, walletKeyFor(id), username, 2))) {
    throw new Error(`wallet not verified for ${id}`);
  }
}

/** Named session whose role may post unpaid replies (moderator). */
async function staffStore(name: string): Promise<InMemoryAuthStore> {
  const store = await namedStore(name);
  const existing = await store.getAccount('acc');
  expect(existing).toBeDefined();
  if (existing === undefined) {
    throw new Error('expected account');
  }
  await store.updateAccount({ ...existing, role: 'moderator' });
  return store;
}

/** Signed-in account with rules agreed (name may still be missing). */
async function rulesStore(
  overrides: { name?: string | null; nameSkippedAt?: number | null } = {},
): Promise<InMemoryAuthStore> {
  const store = await seededStore();
  const existing = await store.getAccount('acc');
  expect(existing).toBeDefined();
  if (existing === undefined) {
    throw new Error('expected account');
  }
  const name = overrides.name === undefined ? existing.name : overrides.name;
  await store.updateAccount({
    ...existing,
    name,
    username:
      name !== null && name.trim() !== ''
        ? name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
        : (existing.username ?? null),
    rulesAgreedAt: now(),
    ...(overrides.nameSkippedAt === undefined ? {} : { nameSkippedAt: overrides.nameSkippedAt }),
  });
  return store;
}

function throwingStore(overrides: Partial<MessageStore> = {}): MessageStore {
  const boom = async (): Promise<never> => {
    throw new Error('boom');
  };
  return {
    listLatest: boom,
    listFeed: boom,
    listReplies: boom,
    listRecentReplies: boom,
    listDebug: boom,
    postCountsByUtcDay: boom,
    listHidden: boom,
    listIdsByPrefix: boom,
    listPlaces: async () => [],
    listShopPins: boom,
    listLiveAssignedShops: boom,
    listDirectChildren: boom,
    listChildIds: boom,
    listPublishedEventIds: boom,
    create: boom,
    findLiveByAccountContent: boom,
    accountHasLivePost: boom,
    accountHasLiveTopLevelPost: boom,
    accountHasTopLevelPost: boom,
    createFirstPost: boom,
    accountHasLiveTopLevelMediaPost: boom,
    latestLiveTopLevelMediaId: boom,
    accountHasWelcomeGift: boom,
    countByAccount: boom,
    countByPubkey: boom,
    countAttributedReplies: boom,
    listPostsByAccount: boom,
    listPostsByPubkey: boom,
    countShopsByAccount: boom,
    listShopsByAccount: boom,
    countShopsByPubkey: boom,
    listShopsByPubkey: boom,
    countCreditsByAccount: boom,
    listCreditsByAccount: boom,
    countCreditsByPubkey: boom,
    listCreditsByPubkey: boom,
    listRepliesByAccount: boom,
    listRepliesByPubkey: boom,
    getPhoto: boom,
    getExtraPhoto: boom,
    listExtraPhotos: boom,
    getPhotoContentTypes: boom,
    getPhotoSet: boom,
    deleteById: boom,
    markDeleted: boom,
    markUndeleted: boom,
    setPlace: boom,
    setShopAccount: boom,
    appendEdit: boom,
    listEdits: boom,
    getById: boom,
    getByIds: boom,
    getByEventId: boom,
    claimUnsigned: boom,
    claimUnpublished: boom,
    listPendingSigned: boom,
    listSignedMissingPhoto: boom,
    listSignedMissingVideo: boom,
    listSignedMissingHashtags: boom,
    clearSignedEvent: boom,
    resetSignedEvent: boom,
    updateText: boom,
    updatePhoto: boom,
    replacePhotos: boom,
    updateSignedEvent: boom,
    updatePublishState: boom,
    addSats: boom,
    addReceivedSats: boom,
    claimZapPayment: boom,
    zapPaymentReceiptId: boom,
    recordZapReceipt: boom,
    recordInvoiceAttempt: boom,
    heartStats: boom,
    heartSenders: boom,
    listInvoiceAttempts: boom,
    listInvoiceAttemptsForMessage: boom,
    listRecentOkInvoiceAttempts: boom,
    recordZapIngest: boom,
    listZapIngests: boom,
    findOkInvoiceByPaymentHash: boom,
    findOkInvoiceByDescription: boom,
    findOkInvoiceByPr: boom,
    updateZapReceiptGift: boom,
    getZapReceiptGift: boom,
    listZapReceiptsAwaitingGiftReply: boom,
    listInvoiceAttemptsForPayer: boom,
    listIndexedZapIngests: boom,
    listAuthoredMessages: boom,
    listFundedCredits: boom,
    listOpenConversationZapEventIds: boom,
    attributeZapReceipt: boom,
    recordZapper: boom,
    listZapperPubkeys: boom,
    listZappers: boom,
    blockPubkeyAndHideRows: boom,
    unblockPubkeyByMessage: boom,
    isPubkeyBlocked: boom,
    isZapperPubkey: boom,
    listBlockedPubkeys: boom,
    listBlockedPubkeyRows: boom,
    listUnattributedIndexedReceipts: (_limit, _before) => boom(),
    listCreditPayers: boom,
    previewCreditPayerSnapshot: boom,
    sumUnassignedCreditSats: boom,
    listRepayments: boom,
    listLoanLedger: boom,
    markRepaymentPaid: boom,
    listRepaymentParts: boom,
    withAccountLocks: async () => boom(),
    withMessageLock: async () => boom(),
    withRepaymentLock: async () => boom(),
    markRepaymentPartPaid: boom,
    isClaimOnlyRepaymentInvoice: boom,
    settleRepaymentPayment: boom,
    settleRepaymentPaymentLocked: boom,
    closeCredit: boom,
    ...overrides,
  };
}

describe('GET /messages', () => {
  it('returns 401 without an Authorization header', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 401 for a non-Bearer scheme', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages', {
      headers: { authorization: 'Basic abc' },
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for an empty bearer token', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages', {
      headers: { authorization: 'Bearer    ' },
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for an unknown token', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages', {
      headers: { authorization: 'Bearer nope' },
    });
    expect(res.status).toBe(401);
  });

  it('returns 409 when rules are not agreed', async () => {
    const res = await mount(await seededStore()).request('/messages', { headers: AUTH });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'missing_requirements',
      missing: ['rules'],
    });
  });

  it('returns an empty list', async () => {
    const res = await mount(await rulesStore()).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
  });

  it('exposes goalClosedAt on closed credits in list and single-message JSON only', async () => {
    const closedId = '16161616-1616-4161-8161-161616161616';
    const openId = '17171717-1717-4171-8171-171717171717';
    const closedAt = new Date('2026-11-12T09:10:11.000Z');
    const messageStore = new InMemoryMessageStore([
      {
        id: closedId,
        accountId: 'acc',
        name: 'Ada',
        text: 'closed credit',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        goalRepayable: true,
        goalClosedAt: closedAt,
      },
      {
        id: openId,
        accountId: 'acc',
        name: 'Ada',
        text: 'open credit',
        createdAt: new Date(now() + 1),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        goalRepayable: true,
      },
    ]);
    const app = mount(await rulesStore(), messageStore);

    const listed = await app.request('/messages', { headers: AUTH });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as {
      messages: Array<{ id: string; goalClosedAt?: string }>;
    };
    expect(listBody.messages.find((row) => row.id === closedId)?.goalClosedAt).toBe(
      closedAt.toISOString(),
    );
    expect(listBody.messages.find((row) => row.id === openId)).not.toHaveProperty('goalClosedAt');

    const single = await app.request(`/messages/${closedId}`);
    expect(single.status).toBe(200);
    expect(await single.json()).toMatchObject({
      id: closedId,
      goalRepayable: true,
      goalClosedAt: closedAt.toISOString(),
    });
  });

  it('exposes the stored goalFundedAt in list and single JSON, never on replies', async () => {
    const fundedId = '18181818-1818-4181-8181-181818181818';
    const collectingId = '19191919-1919-4191-8191-191919191919';
    const plainId = '1a1a1a1a-1a1a-41a1-81a1-1a1a1a1a1a1a';
    const replyId = '1b1b1b1b-1b1b-41b1-81b1-1b1b1b1b1b1b';
    const fundedAt = new Date('2026-11-10T08:09:10.123Z');
    // The funded fiat credit collected less than its typed amount today: the
    // stored stamp (set under the old sats rule) still wins, never a recount.
    const messageStore = new InMemoryMessageStore([
      {
        id: fundedId,
        accountId: 'acc',
        name: 'Ada',
        text: 'funded credit',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        sats: 1000,
        amountUsd: '0.50',
        goalSats: 1000,
        goalCurrency: 'USD',
        goalAmount: '10.00',
        goalRepayable: true,
        goalTermDays: 30,
        goalFundedAt: fundedAt,
      },
      {
        id: collectingId,
        accountId: 'acc',
        name: 'Ada',
        text: 'collecting credit',
        createdAt: new Date(now() + 1),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        goalSats: 1000,
        goalRepayable: true,
        goalTermDays: 30,
        goalFundedAt: null,
      },
      {
        id: plainId,
        accountId: 'acc',
        name: 'Ada',
        text: 'no ask',
        createdAt: new Date(now() + 2),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      },
      {
        id: replyId,
        accountId: 'acc',
        name: 'Ada',
        text: 'reply',
        createdAt: new Date(now() + 3),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        parentId: fundedId,
        sats: 21,
      },
    ]);
    const app = mount(await rulesStore(), messageStore);

    const listed = await app.request('/messages', { headers: AUTH });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as {
      messages: Array<{ id: string; goalFundedAt?: string }>;
    };
    expect(listBody.messages.find((row) => row.id === fundedId)?.goalFundedAt).toBe(
      fundedAt.toISOString(),
    );
    expect(listBody.messages.find((row) => row.id === collectingId)).not.toHaveProperty(
      'goalFundedAt',
    );
    expect(listBody.messages.find((row) => row.id === plainId)).not.toHaveProperty('goalFundedAt');

    const single = await app.request(`/messages/${fundedId}`);
    expect(single.status).toBe(200);
    expect(await single.json()).toMatchObject({
      id: fundedId,
      goalRepayable: true,
      goalCurrency: 'USD',
      goalFundedAt: fundedAt.toISOString(),
    });
    const collecting = await app.request(`/messages/${collectingId}`);
    expect(collecting.status).toBe(200);
    expect(await collecting.json()).not.toHaveProperty('goalFundedAt');

    const replies = await app.request(`/messages/${fundedId}/replies`);
    expect(replies.status).toBe(200);
    const replyBody = (await replies.json()) as { messages: Array<{ id: string }> };
    expect(replyBody.messages.map((row) => row.id)).toEqual([replyId]);
    expect(replyBody.messages[0]).not.toHaveProperty('goalFundedAt');
  });

  it('drops missing-file video notes from the list', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore([
      {
        id: '5c5051d3-adba-44f9-a964-9bd0df1ce084',
        accountId: 'acc',
        name: 'Ada',
        text: 'clip gone',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: true,
        videoContentType: 'video/mp4',
      },
    ]);
    const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
    expect(await messageStore.getById('5c5051d3-adba-44f9-a964-9bd0df1ce084')).toBeUndefined();
  });

  it('keeps nextCursor when a full page drops a missing-file parent', async () => {
    const goneId = '5c5051d3-adba-44f9-a964-9bd0df1ce090';
    const liveId = '5c5051d3-adba-44f9-a964-9bd0df1ce091';
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore([
      {
        id: goneId,
        accountId: 'acc',
        name: 'Ada',
        text: 'clip gone',
        createdAt: new Date(now() + 1),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: true,
        videoContentType: 'video/mp4',
      },
      {
        id: liveId,
        accountId: 'acc',
        name: 'Ada',
        text: 'still here',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
    ]);
    const res = await mount(authStore, messageStore).request('/messages?limit=1', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string }>;
      nextCursor?: string;
    };
    expect(body.messages).toEqual([]);
    expect(typeof body.nextCursor).toBe('string');
    expect(await messageStore.getById(goneId)).toBeUndefined();
    expect(await messageStore.getById(liveId)).toBeDefined();
  });

  it('keeps replyCount of live attributed children without dropping missing-file video replies on the list path', async () => {
    const parentId = '5c5051d3-adba-44f9-a964-9bd0df1ce085';
    const goneChildId = '5c5051d3-adba-44f9-a964-9bd0df1ce086';
    const keptChildId = '5c5051d3-adba-44f9-a964-9bd0df1ce087';
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore([
      {
        id: parentId,
        accountId: 'acc',
        name: 'Ada',
        text: 'live parent',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: goneChildId,
        accountId: 'acc',
        name: 'Ada',
        text: 'clip gone',
        createdAt: new Date(now() + 1),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: true,
        videoContentType: 'video/mp4',
      },
      {
        id: keptChildId,
        accountId: 'acc',
        name: 'Ada',
        text: 'text reply',
        createdAt: new Date(now() + 2),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
    ]);
    const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; replyCount: number; text: string }>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.id).toBe(parentId);
    expect(body.messages[0]?.replyCount).toBe(2);
    expect(await messageStore.getById(goneChildId)).toBeDefined();
    expect(await messageStore.getById(keptChildId)).toBeDefined();
    expect(await messageStore.getById(parentId)).toBeDefined();
  });

  it('lists replyCount above the 200-reply list window', async () => {
    const parentId = '5c5051d3-adba-44f9-a964-9bd0df1ce088';
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent with many replies',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    });
    for (let i = 0; i < 201; i++) {
      await messageStore.create({
        id: crypto.randomUUID(),
        accountId: 'acc',
        name: 'Ada',
        text: `reply ${i}`,
        createdAt: new Date(now() + 1 + i),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      });
    }
    const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; replyCount: number }>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.id).toBe(parentId);
    expect(body.messages[0]?.replyCount).toBe(201);
  });

  it('returns newest first', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    const app = mount(authStore, messageStore);
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'older' }),
    });
    expect(first.status).toBe(200);
    await messageStore.create({
      id: 'later',
      accountId: 'acc',
      name: 'Ada',
      text: 'newer',
      createdAt: new Date(now() + 1_000),
      ...unsignedNostrDefaults(),
      hasPhoto: false,
    });
    const res = await app.request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ text: string }> };
    expect(body.messages.map((m) => m.text)).toEqual(['newer', 'older']);
  });

  it('marks a signed note payable only when its author has a verified wallet', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'pay-1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages',
      { headers: AUTH },
    );
    expect(res.status).toBe(200);
    type Row = { payable: boolean; authorCanReceive: boolean; role: string };
    const body = (await res.json()) as { messages: Row[] };
    expect(body.messages[0]?.payable).toBe(true);
    expect(body.messages[0]?.authorCanReceive).toBe(true);
    expect(body.messages[0]?.role).toBe('verified');
    const off = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    const offBody = (await off.json()) as { messages: Row[] };
    expect(offBody.messages[0]?.payable).toBe(false);
    expect(offBody.messages[0]?.authorCanReceive).toBe(false);
    const unverified = await rulesStore({ name: 'Ada' });
    const plain = await mount(unverified, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages',
      { headers: AUTH },
    );
    const plainBody = (await plain.json()) as { messages: Row[] };
    expect(plainBody.messages[0]?.payable).toBe(false);
    expect(plainBody.messages[0]?.authorCanReceive).toBe(false);
  });

  it('keeps authorCanReceive true on an unsigned note of an author who can receive', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'unsigned-1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages',
      { headers: AUTH },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ payable: boolean; authorCanReceive: boolean }>;
    };
    expect(body.messages[0]?.payable).toBe(false);
    expect(body.messages[0]?.authorCanReceive).toBe(true);
  });

  it('includes the live author role for moderator, founder, and verified', async () => {
    for (const role of ['moderator', 'founder', 'verified'] as const) {
      const authStore = await namedStore('Ada');
      const account = await authStore.getAccount('acc');
      expect(account).toBeDefined();
      if (account === undefined) {
        throw new Error('expected account');
      }
      await authStore.updateAccount({ ...account, role });
      const messageStore = new InMemoryMessageStore();
      await messageStore.create({
        id: `msg-${role}`,
        accountId: 'acc',
        name: 'Ada',
        text: 'hi',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      });
      const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { messages: Array<{ role: string }> };
      expect(body.messages[0]?.role).toBe(role);
    }
  });

  it('marks a note with an empty eventId as not payable', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'empty-eid',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: '',
    });
    const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ payable: boolean }> };
    expect(body.messages[0]?.payable).toBe(false);
  });

  it('marks a signed note without a verified wallet as not payable', async () => {
    const authStore = await rulesStore({ name: 'Ada' });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'nopay',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'aa'.repeat(32),
    });
    const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ payable: boolean; role: string }> };
    expect(body.messages[0]?.payable).toBe(false);
    expect(body.messages[0]?.role).toBe('basis');
  });

  it('defaults role to basis and payable to false when the author is missing', async () => {
    const authStore = await rulesStore();
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'orphan',
      accountId: 'gone',
      name: 'Ghost',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ff'.repeat(32),
    });
    const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ payable: boolean; role: string }> };
    expect(body.messages[0]?.payable).toBe(false);
    expect(body.messages[0]?.role).toBe('basis');
  });

  it('returns 503 and logs when listFeed throws', async () => {
    const res = await mount(await rulesStore(), throwingStore()).request('/messages', {
      headers: AUTH,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.list.failed')).toBe(true);
  });

  it('lists external and member notes with via only on the external note', async () => {
    const authStore = await rulesStore();
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'damus-list',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'ab'.repeat(32),
    });
    await messageStore.create({
      id: 'member-list',
      accountId: 'acc',
      name: 'Ada',
      text: 'member note',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'cd'.repeat(32),
    });
    const res = await mount(authStore, messageStore).request('/messages', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{
        text: string;
        payable: boolean;
        role?: string;
        hasVideo: boolean;
        via?: string;
      }>;
    };
    const external = body.messages.find((row) => row.text === 'hi');
    expect(external).toMatchObject({ payable: false, hasVideo: false, via: 'nostr' });
    expect(external).not.toHaveProperty('role');
    expect(external).not.toHaveProperty('accountId');
    const member = body.messages.find((row) => row.text === 'member note');
    expect(member).toMatchObject({ payable: false, hasVideo: false, role: 'basis' });
    expect(member).not.toHaveProperty('via');
  });

  it('pages with limit and nextCursor', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000001',
      accountId: 'acc',
      name: 'Ada',
      text: 'oldest',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000002',
      accountId: 'acc',
      name: 'Ada',
      text: 'middle',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000003',
      accountId: 'acc',
      name: 'Ada',
      text: 'newest',
      createdAt: new Date(now() + 2),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const app = mount(authStore, messageStore);
    const first = await app.request('/messages?limit=2', { headers: AUTH });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      messages: Array<{ id: string }>;
      nextCursor?: string;
    };
    expect(firstBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000002',
    ]);
    expect(typeof firstBody.nextCursor).toBe('string');
    const cursor = firstBody.nextCursor;
    expect(cursor).toBeDefined();
    if (cursor === undefined) {
      throw new Error('expected nextCursor');
    }
    const second = await app.request(`/messages?limit=2&cursor=${encodeURIComponent(cursor)}`, {
      headers: AUTH,
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      messages: Array<{ id: string }>;
      nextCursor?: string;
    };
    expect(secondBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(secondBody).not.toHaveProperty('nextCursor');
  });

  it('omits notes with sats greater than zero in unpaid mode', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'unpaid-note',
      accountId: 'acc',
      name: 'Ada',
      text: 'unpaid',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: 'paid-note',
      accountId: 'acc',
      name: 'Ada',
      text: 'paid',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 21,
    });
    const res = await mount(authStore, messageStore).request('/messages?mode=unpaid', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ id: string }> };
    expect(body.messages.map((row) => row.id)).toEqual(['unpaid-note']);
  });

  it('includes unpaid staff notes but drops an unpaid staff ask in active mode', async () => {
    const authStore = await namedStore('Ada');
    await authStore.createAccount({
      id: 'founder-1',
      linkingKey: null,
      role: 'founder',
      name: 'Founder',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: now(),
      rulesAgreedAt: now(),
    });
    await authStore.createAccount({
      id: 'mod-1',
      linkingKey: null,
      role: 'moderator',
      name: 'Mod',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'c'.repeat(64),
      createdAt: now(),
      rulesAgreedAt: now(),
    });
    await authStore.createAccount({
      id: 'dev-1',
      linkingKey: null,
      role: 'software_developer',
      name: 'Dev',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'd'.repeat(64),
      createdAt: now(),
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'unpaid-basis',
      accountId: 'acc',
      name: 'Ada',
      text: 'unpaid basis',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: 'paid-basis',
      accountId: 'acc',
      name: 'Ada',
      text: 'paid basis',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 21,
    });
    await messageStore.create({
      id: 'unpaid-founder',
      accountId: 'founder-1',
      name: 'Founder',
      text: 'unpaid founder',
      createdAt: new Date(now() + 2),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: 'unpaid-moderator',
      accountId: 'mod-1',
      name: 'Mod',
      text: 'unpaid moderator',
      createdAt: new Date(now() + 3),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: 'unpaid-software-developer',
      accountId: 'dev-1',
      name: 'Dev',
      text: 'unpaid software developer',
      createdAt: new Date(now() + 4),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: 'unpaid-moderator-ask',
      accountId: 'mod-1',
      name: 'Mod',
      text: 'unpaid moderator ask',
      createdAt: new Date(now() + 5),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21_000,
    });
    const res = await mount(authStore, messageStore).request('/messages?mode=active', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ id: string }> };
    expect(body.messages.map((row) => row.id).sort()).toEqual(
      ['paid-basis', 'unpaid-founder', 'unpaid-moderator', 'unpaid-software-developer'].sort(),
    );
    expect(body.messages.map((row) => row.id)).not.toContain('unpaid-basis');
    expect(body.messages.map((row) => row.id)).not.toContain('unpaid-moderator-ask');
  });

  it('lists only positive sats newest-sats-first in popular mode', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000011',
      accountId: 'acc',
      name: 'Ada',
      text: 'zero',
      createdAt: new Date(now() + 3),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000012',
      accountId: 'acc',
      name: 'Ada',
      text: 'low',
      createdAt: new Date(now() + 2),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 10,
    });
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000013',
      accountId: 'acc',
      name: 'Ada',
      text: 'high',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      sats: 50,
    });
    const res = await mount(authStore, messageStore).request('/messages?mode=popular', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ id: string; sats: number }> };
    expect(body.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000013',
      '00000000-0000-4000-8000-000000000012',
    ]);
    expect(body.messages.map((row) => row.sats)).toEqual([50, 10]);
    const paged = await mount(authStore, messageStore).request('/messages?mode=popular&limit=1', {
      headers: AUTH,
    });
    expect(paged.status).toBe(200);
    const pagedBody = (await paged.json()) as {
      messages: Array<{ id: string }>;
      nextCursor?: string;
    };
    expect(pagedBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000013',
    ]);
    expect(typeof pagedBody.nextCursor).toBe('string');
    expect(pagedBody.nextCursor).toBeDefined();
    if (pagedBody.nextCursor === undefined) {
      throw new Error('expected popular nextCursor');
    }
    expect(decodeMessageFeedCursor(pagedBody.nextCursor)).toMatchObject({
      k: 's',
      s: 50,
      i: '00000000-0000-4000-8000-000000000013',
    });
    const secondPopular = await mount(authStore, messageStore).request(
      `/messages?mode=popular&limit=1&cursor=${encodeURIComponent(pagedBody.nextCursor)}`,
      { headers: AUTH },
    );
    expect(secondPopular.status).toBe(200);
    const secondPopularBody = (await secondPopular.json()) as { messages: Array<{ id: string }> };
    expect(secondPopularBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000012',
    ]);
  });

  it('returns 400 for an invalid mode', async () => {
    const res = await mount(await rulesStore()).request('/messages?mode=nope', { headers: AUTH });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid mode' });
  });

  it('returns 400 for an invalid hashtag', async () => {
    const app = mount(await rulesStore());
    for (const hashtag of [
      '',
      '%2321GiftsShop',
      '21-gifts',
      '_nope',
      'a'.repeat(65),
      '21%20gifts',
    ]) {
      const res = await app.request(`/messages?hashtag=${hashtag}`, { headers: AUTH });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid hashtag' });
    }
  });

  it('returns 400 for an invalid country', async () => {
    const app = mount(await rulesStore());
    for (const country of ['', 'ph', 'PHL', 'P1', '%20PH']) {
      const res = await app.request(`/messages?country=${country}`, { headers: AUTH });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid country' });
    }
  });

  it('lists only notes pinned in the country', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    const pins = [
      { id: '00000000-0000-4000-8000-000000000031', lat: 14.5995, lng: 120.9842 },
      { id: '00000000-0000-4000-8000-000000000032', lat: -1.2921, lng: 36.8219 },
      { id: '00000000-0000-4000-8000-000000000033', lat: 30, lng: -40 },
    ];
    for (const [index, pin] of pins.entries()) {
      await messageStore.create({
        id: pin.id,
        accountId: 'acc',
        name: 'Ada',
        text: 'Shop #21GiftsShop',
        createdAt: new Date(now() + index),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        place: { lat: pin.lat, lng: pin.lng, label: null, address: null },
      });
    }
    const app = mount(authStore, messageStore);
    const philippines = await app.request('/messages?hashtag=21GiftsShop&country=PH', {
      headers: AUTH,
    });
    expect(philippines.status).toBe(200);
    expect(
      ((await philippines.json()) as { messages: Array<{ id: string }> }).messages.map(
        (row) => row.id,
      ),
    ).toEqual(['00000000-0000-4000-8000-000000000031']);
    const kenya = await app.request('/messages?country=KE', { headers: AUTH });
    expect(
      ((await kenya.json()) as { messages: Array<{ id: string }> }).messages.map((row) => row.id),
    ).toEqual(['00000000-0000-4000-8000-000000000032']);
    const none = await app.request('/messages?country=CH', { headers: AUTH });
    expect(await none.json()).toEqual({ messages: [] });
  });

  it('lists only notes whose text contains the hashtag token', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000021',
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000022',
      accountId: 'acc',
      name: 'Ada',
      text: 'living room',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const app = mount(authStore, messageStore);
    const filtered = await app.request('/messages?hashtag=21GiftsShop', { headers: AUTH });
    expect(filtered.status).toBe(200);
    const filteredBody = (await filtered.json()) as { messages: Array<{ id: string }> };
    expect(filteredBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000021',
    ]);
    const all = await app.request('/messages', { headers: AUTH });
    expect(all.status).toBe(200);
    const allBody = (await all.json()) as { messages: Array<{ id: string }> };
    expect(allBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000022',
      '00000000-0000-4000-8000-000000000021',
    ]);
  });

  it('pages hashtag matches without mixing in untagged notes', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000023',
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000024',
      accountId: 'acc',
      name: 'Ada',
      text: 'also #21giftsshop here',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '00000000-0000-4000-8000-000000000025',
      accountId: 'acc',
      name: 'Ada',
      text: 'living room',
      createdAt: new Date(now() + 2),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const app = mount(authStore, messageStore);
    const first = await app.request('/messages?hashtag=21GiftsShop&limit=1', { headers: AUTH });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      messages: Array<{ id: string }>;
      nextCursor?: string;
    };
    expect(firstBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000023',
    ]);
    expect(typeof firstBody.nextCursor).toBe('string');
    const cursor = firstBody.nextCursor;
    expect(cursor).toBeDefined();
    if (cursor === undefined) {
      throw new Error('expected nextCursor');
    }
    const second = await app.request(
      `/messages?hashtag=21GiftsShop&limit=1&cursor=${encodeURIComponent(cursor)}`,
      { headers: AUTH },
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { messages: Array<{ id: string }> };
    expect(secondBody.messages.map((row) => row.id)).toEqual([
      '00000000-0000-4000-8000-000000000024',
    ]);
  });

  it('returns 400 for an invalid limit', async () => {
    const app = mount(await rulesStore());
    for (const limit of ['0', '201', 'abc']) {
      const res = await app.request(`/messages?limit=${limit}`, { headers: AUTH });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid limit' });
    }
  });

  it('returns 400 for an invalid cursor', async () => {
    const app = mount(await rulesStore());
    const garbage = await app.request('/messages?cursor=%%%', { headers: AUTH });
    expect(garbage.status).toBe(400);
    expect(await garbage.json()).toEqual({ error: 'Invalid cursor' });
    const popularCursor = encodeMessageFeedCursor({
      k: 's',
      s: 21,
      c: new Date(now()).toISOString(),
      i: '00000000-0000-0000-0000-000000000001',
    });
    const wrongKind = await app.request(
      `/messages?mode=all&cursor=${encodeURIComponent(popularCursor)}`,
      { headers: AUTH },
    );
    expect(wrongKind.status).toBe(400);
    expect(await wrongKind.json()).toEqual({ error: 'Invalid cursor' });
    const timeCursor = encodeMessageFeedCursor({
      k: 't',
      c: new Date(now()).toISOString(),
      i: '00000000-0000-0000-0000-000000000001',
    });
    const popularWrongKind = await app.request(
      `/messages?mode=popular&cursor=${encodeURIComponent(timeCursor)}`,
      { headers: AUTH },
    );
    expect(popularWrongKind.status).toBe(400);
    expect(await popularWrongKind.json()).toEqual({ error: 'Invalid cursor' });
    const nonUuidId = encodeMessageFeedCursor({
      k: 't',
      c: new Date(now()).toISOString(),
      i: 'note-1',
    });
    const nonUuid = await app.request(`/messages?cursor=${encodeURIComponent(nonUuidId)}`, {
      headers: AUTH,
    });
    expect(nonUuid.status).toBe(400);
    expect(await nonUuid.json()).toEqual({ error: 'Invalid cursor' });
  });
});

describe('GET /messages/compose-target', () => {
  async function withPlatform(
    authStore: InMemoryAuthStore,
    overrides: { name?: string | null; wallet?: boolean } = {},
  ): Promise<void> {
    await authStore.createAccount({
      id: 'plat',
      linkingKey: null,
      role: 'basis',
      name: overrides.name === undefined ? '21.gifts' : overrides.name,
      username: 'gifts',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 2,
      rulesAgreedAt: now(),
      isPlatform: true,
      walletRequired: true,
    });
    if (overrides.wallet !== false) {
      await verifyWallet(authStore, 'plat');
    }
  }

  it('returns 401 without a session', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages/compose-target');
    expect(res.status).toBe(401);
  });

  it('returns 409 when forum.post requirements are missing', async () => {
    const res = await mount(await seededStore()).request('/messages/compose-target', {
      headers: AUTH,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'missing_requirements',
      missing: ['rules', 'name', 'username', 'lightning-address'],
    });
  });

  it('returns 503 when the platform account is missing', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages/compose-target', {
      headers: AUTH,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
  });

  it('returns 503 when the platform profile note is missing', async () => {
    const authStore = await namedStore('Ada');
    await withPlatform(authStore, { name: null, wallet: false });
    const res = await mount(authStore).request('/messages/compose-target', { headers: AUTH });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
  });

  it('returns 400 without a code while a receiving platform note is still unsigned', async () => {
    const authStore = await namedStore('Ada');
    await withPlatform(authStore);
    const res = await mount(authStore, new InMemoryMessageStore(), {
      lnurlServer: LNURL_SERVER,
    }).request('/messages/compose-target', { headers: AUTH });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This message cannot be paid yet' });
  });

  it('returns 400 when the platform profile note is not payable', async () => {
    const authStore = await namedStore('Ada');
    await withPlatform(authStore);
    const res = await mount(authStore).request('/messages/compose-target', { headers: AUTH });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This message cannot be paid yet',
      code: 'cannot_receive',
    });
  });

  it('returns the platform profile note when it is payable', async () => {
    const authStore = await namedStore('Ada');
    await withPlatform(authStore);
    const platform = await authStore.getAccount('plat');
    expect(platform).toBeDefined();
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await authStore.updateAccount({ ...platform!, profileMessageId: noteId });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'plat',
      name: '21.gifts',
      text: '21.gifts',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages/compose-target',
      { headers: AUTH },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messageId: noteId, sats: 0, firstPostFree: true });
  });

  it('reports firstPostFree false once the member has a hidden top-level note', async () => {
    const authStore = await namedStore('Ada');
    await withPlatform(authStore);
    const platform = await authStore.getAccount('plat');
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';
    await authStore.updateAccount({ ...platform!, profileMessageId: noteId });
    const messageStore = new InMemoryMessageStore();
    for (const [id, accountId] of [
      [noteId, 'plat'],
      ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9', 'acc'],
    ] as const) {
      await messageStore.create({
        id,
        accountId,
        name: 'Ada',
        text: 'hello',
        createdAt: new Date(now()),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        eventId: id === noteId ? 'ee'.repeat(32) : null,
      });
    }
    await messageStore.markDeleted('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9', new Date(now()), 'plat');
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages/compose-target',
      { headers: AUTH },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messageId: noteId, sats: 0, firstPostFree: false });
  });

  it('returns 400 when the platform account has no verified wallet', async () => {
    const authStore = await namedStore('Ada');
    await withPlatform(authStore, { wallet: false });
    const platform = await authStore.getAccount('plat');
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
    await authStore.updateAccount({ ...platform!, profileMessageId: noteId });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'plat',
      name: '21.gifts',
      text: '21.gifts',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages/compose-target',
      { headers: AUTH },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This message cannot be paid yet',
      code: 'cannot_receive',
    });
  });

  it('returns 503 when listing accounts throws', async () => {
    const authStore = await namedStore('Ada');
    authStore.listAccounts = async () => {
      throw new Error('boom');
    };
    const res = await mount(authStore).request('/messages/compose-target', { headers: AUTH });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
  });

  it('returns 503 when the stored profile row is gone', async () => {
    const authStore = await namedStore('Ada');
    await withPlatform(authStore);
    const platform = await authStore.getAccount('plat');
    expect(platform).toBeDefined();
    const noteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await authStore.updateAccount({ ...platform!, profileMessageId: noteId });
    const messageStore = new InMemoryMessageStore();
    messageStore.getById = async () => undefined;
    const res = await mount(authStore, messageStore).request('/messages/compose-target', {
      headers: AUTH,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
  });
});

describe('POST /messages', () => {
  it('uses the default post limiter when omitted', async () => {
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore: await namedStore('Ada'),
        now,
      }),
    );
    const hit = async (): Promise<number> =>
      (
        await app.request('/messages', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'hi' }),
        })
      ).status;
    expect(await hit()).toBe(200);
    expect(await hit()).toBe(429);
  });

  /** `namedStore('Ada')` with `acc` lowered to basis. */
  async function basisStore(): Promise<InMemoryAuthStore> {
    const store = await namedStore('Ada');
    const acc = await store.getAccount('acc');
    await store.updateAccount({ ...acc!, role: 'basis' });
    return store;
  }

  /** A top-level or reply row by `accountId` for the first-post rule. */
  function ownRow(id: string, accountId: string, parentId: string | null = null): MessageRow {
    return {
      id,
      accountId,
      name: 'Ada',
      text: 'earlier',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    };
  }

  it('returns 403 when a basis account posts without paying after its first post', async () => {
    const store = await namedStore('Ada');
    const acc = await store.getAccount('acc');
    expect(acc).toBeDefined();
    await store.updateAccount({ ...acc!, role: 'basis' });
    const messages = new InMemoryMessageStore([
      ownRow('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'acc'),
    ]);
    const res = await mount(store, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'A post needs a Bitcoin payment' });
  });

  it('returns 403 for an unpaid text post when the earlier note is hidden', async () => {
    const store = await basisStore();
    const messages = new InMemoryMessageStore([
      ownRow('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'acc'),
    ]);
    await messages.markDeleted('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', new Date(now()), 'mod');
    const res = await mount(store, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'A post needs a Bitcoin payment' });
  });

  it('stores a basis member first text post free once', async () => {
    const store = await basisStore();
    const messages = new InMemoryMessageStore();
    const app = mount(store, messages);
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'my first post', goalCurrency: 'BTC', goalAmount: '2100' }),
    });
    expect(first.status).toBe(200);
    const created = (await first.json()) as { id: string; text: string; goalSats: number };
    expect(created.text).toBe('my first post');
    expect(created.goalSats).toBe(2100);
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'my second post' }),
    });
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual({ error: 'A post needs a Bitcoin payment' });
  });

  it('ignores the profile note and replies when deciding the first post', async () => {
    const store = await basisStore();
    const acc = await store.getAccount('acc');
    const profileId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
    await store.updateAccount({ ...acc!, profileMessageId: profileId });
    const messages = new InMemoryMessageStore([
      ownRow(profileId, 'acc'),
      ownRow('cccccccc-cccc-4ccc-8ccc-ccccccccccc3', 'other'),
      ownRow('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4', 'acc', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'),
    ]);
    const res = await mount(store, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(200);
  });

  it('keeps an unpaid text reply at 403 for a member without a post', async () => {
    const store = await basisStore();
    const messages = new InMemoryMessageStore([
      ownRow('cccccccc-cccc-4ccc-8ccc-ccccccccccc5', 'other'),
    ]);
    const res = await mount(store, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', inReplyTo: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc5' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'A reply needs a Bitcoin payment' });
  });

  it('posts an unpaid text reply on the member own note and keeps a second top-level post paid', async () => {
    const store = await basisStore();
    const parentId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc6';
    const messages = new InMemoryMessageStore([ownRow(parentId, 'acc')]);
    const app = mount(store, messages);
    const res = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'my own reply', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { text: string; parentId: string };
    expect(created.text).toBe('my own reply');
    expect(created.parentId).toBe(parentId);
    const topLevel = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'a second top-level post' }),
    });
    expect(topLevel.status).toBe(403);
    expect(await topLevel.json()).toEqual({ error: 'A post needs a Bitcoin payment' });
  });

  it('keeps the reply limiter on an unpaid reply to the own note', async () => {
    const store = await basisStore();
    const parentId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc7';
    const messages = new InMemoryMessageStore([ownRow(parentId, 'acc')]);
    const replyLimiter = new PostRateLimiter(REPLY_POST_CAPS);
    vi.spyOn(replyLimiter, 'check').mockReturnValue('hour');
    const res = await mount(store, messages, { replyLimiter }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'too soon', inReplyTo: parentId }),
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many messages' });
    expect(await messages.listReplies(parentId, 10, false)).toHaveLength(0);
  });

  it('lets only one of two concurrent first posts through free', async () => {
    const store = await basisStore();
    const messages = new InMemoryMessageStore();
    const app = mount(store, messages, {
      postLimiter: { check: () => null } as unknown as PostRateLimiter,
    });
    const post = (text: string): Promise<Response> =>
      Promise.resolve(
        app.request('/messages', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        }),
      );
    const statuses = (await Promise.all([post('one'), post('two')])).map((res) => res.status);
    expect(statuses.sort()).toEqual([200, 403]);
    expect(await messages.accountHasTopLevelPost('acc', null)).toBe(true);
  });

  it('returns 403 when the first-post insert finds a note written meanwhile', async () => {
    const store = await basisStore();
    class RacedStore extends InMemoryMessageStore {
      override createFirstPost(): Promise<MessageRow | undefined> {
        return Promise.resolve(undefined);
      }
    }
    const messages = new RacedStore();
    const res = await mount(store, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'A post needs a Bitcoin payment' });
  });

  it('returns 503 when the first-post check fails', async () => {
    const store = await basisStore();
    const res = await mount(
      store,
      throwingStore({ findLiveByAccountContent: () => Promise.resolve(undefined) }),
    ).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
  });

  it('allows a basis account to post a photo', async () => {
    const store = await basisStore();
    const acc = await store.getAccount('acc');
    expect(acc).toBeDefined();
    await store.updateAccount({ ...acc!, role: 'basis' });
    const res = await mount(store).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hi',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hasPhoto: boolean };
    expect(body.hasPhoto).toBe(true);
  });

  const SHOP_PLACE = {
    lat: 47.3,
    lng: 8.5,
    label: 'Stall',
    address: {
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    },
  };
  const NAMED_SHOP_TEXT =
    'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop';

  function shopPlaceForm(form: FormData): void {
    form.set('placeLat', '47.3');
    form.set('placeLng', '8.5');
    form.set('placeLabel', 'Stall');
    form.set('placeStreet', 'Bahnhofstrasse');
    form.set('placeHouseNumber', '1');
    form.set('placePostalCode', '8001');
    form.set('placeCity', 'Zürich');
    form.set('placeCountry', 'CH');
  }

  async function withLuna(auth: InMemoryAuthStore, name: string | null = 'Luna'): Promise<void> {
    await auth.createAccount({
      id: 'shop-acc',
      linkingKey: null,
      role: 'basis',
      name,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'd'.repeat(64),
      createdAt: now(),
      rulesAgreedAt: now(),
    });
    const luna = await auth.getAccount('shop-acc');
    expect(luna).toBeDefined();
    if (luna === undefined) {
      throw new Error('expected luna');
    }
    await auth.updateAccount({ ...luna, username: 'luna', name });
  }

  it('assigns shopUsername on a new shop note and writes no edit history', async () => {
    const auth = await namedStore('Ada');
    await withLuna(auth);
    const messages = new InMemoryMessageStore();
    const setShop = vi.spyOn(messages, 'setShopAccount');
    const res = await mount(auth, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: NAMED_SHOP_TEXT,
        place: SHOP_PLACE,
        shopUsername: '@Luna',
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as {
      id: string;
      shopAccount?: { id: string; username: string; name: string };
    };
    expect(created.shopAccount).toEqual({ id: 'shop-acc', username: 'luna', name: 'Luna' });
    expect((await messages.getById(created.id))?.shopAccount).toEqual(created.shopAccount);
    expect(setShop).not.toHaveBeenCalled();
    expect(await messages.listEdits(created.id)).toEqual([]);
  });

  it('stores an empty account name when the assigned account has none', async () => {
    const auth = await namedStore('Ada');
    await withLuna(auth, null);
    const res = await mount(auth).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: NAMED_SHOP_TEXT,
        place: SHOP_PLACE,
        shopUsername: 'luna',
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { shopAccount?: { name: string } };
    expect(created.shopAccount?.name).toBe('');
  });

  it('lets a basis account assign a shop username on a photo shop note', async () => {
    const auth = await namedStore('Ada');
    const ada = await auth.getAccount('acc');
    expect(ada).toBeDefined();
    await auth.updateAccount({ ...ada!, role: 'basis' });
    await withLuna(auth);
    const res = await mount(auth).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: NAMED_SHOP_TEXT,
        place: SHOP_PLACE,
        shopUsername: 'luna',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { shopAccount?: { username: string } };
    expect(created.shopAccount?.username).toBe('luna');
  });

  it('rejects a blank shop username on a shop note', async () => {
    const auth = await namedStore('Ada');
    const messages = new InMemoryMessageStore();
    const app = mount(auth, messages);
    for (const shopUsername of ['', '   ', '@', null] as const) {
      const res = await app.request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          text: NAMED_SHOP_TEXT,
          place: SHOP_PLACE,
          shopUsername,
        }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'A shop note needs a shop account' });
    }
    const omitted = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: NAMED_SHOP_TEXT, place: SHOP_PLACE }),
    });
    expect(omitted.status).toBe(400);
    expect(await omitted.json()).toEqual({ error: 'A shop note needs a shop account' });
    const form = new FormData();
    form.set('text', NAMED_SHOP_TEXT);
    shopPlaceForm(form);
    form.set('shopUsername', '@');
    const multipart = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(multipart.status).toBe(400);
    expect(await multipart.json()).toEqual({ error: 'A shop note needs a shop account' });
    const plain = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello', shopUsername: '' }),
    });
    expect(plain.status).toBe(200);
    expect(await plain.json()).not.toHaveProperty('shopAccount');
    expect(await messages.listLatest(10)).toHaveLength(1);
  });

  it('rejects a shop username that is not a shop note, a reply, or a usable handle', async () => {
    const auth = await namedStore('Ada');
    const messages = new InMemoryMessageStore();
    const parentId = '11111111-1111-4111-8111-111111111111';
    await messages.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'Parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const app = mount(auth, messages);
    const post = (body: unknown) =>
      app.request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const notShop = await post({ text: 'Hello', shopUsername: 'luna' });
    expect(notShop.status).toBe(400);
    expect(await notShop.json()).toEqual({ error: 'Only a shop note can set a shop account' });
    const reply = await post({
      text: 'Cafe #21GiftsShop',
      inReplyTo: parentId,
      shopUsername: 'luna',
    });
    expect(reply.status).toBe(400);
    expect(await reply.json()).toEqual({ error: 'Only a shop note can set a shop account' });
    const invalid = await post({ text: 'Cafe #21GiftsShop', shopUsername: 'not a user' });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'Username is not valid' });
    const number = await post({ text: 'Cafe #21GiftsShop', shopUsername: 1 });
    expect(number.status).toBe(400);
    expect(await number.json()).toEqual({ error: 'Username is not valid' });
    expect(await messages.listLatest(10)).toHaveLength(1);
  });

  it('returns 404 before create when the shop username is unknown', async () => {
    const auth = await namedStore('Ada');
    const messages = new InMemoryMessageStore();
    const res = await mount(auth, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Cafe #21GiftsShop', shopUsername: 'missing' }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No account with that username' });
    expect(await messages.listLatest(10)).toHaveLength(0);
  });

  it('returns 404 when the stored shop username is blank or null', async () => {
    const auth = await namedStore('Ada');
    const ada = await auth.getAccount('acc');
    expect(ada).toBeDefined();
    if (ada === undefined) {
      throw new Error('expected account');
    }
    const messages = new InMemoryMessageStore();
    const app = mount(auth, messages);
    for (const username of ['   ', null]) {
      vi.spyOn(auth, 'getAccountByUsername').mockResolvedValueOnce({ ...ada, username });
      const res = await app.request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          text: `Cafe ${String(username)} #21GiftsShop`,
          shopUsername: 'luna',
        }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'No account with that username' });
    }
    expect(await messages.listLatest(10)).toHaveLength(0);
  });

  it('does not change the shop account when the same media is posted again', async () => {
    const auth = await namedStore('Ada');
    await withLuna(auth);
    const messages = new InMemoryMessageStore();
    const setShop = vi.spyOn(messages, 'setShopAccount');
    const app = mount(auth, messages);
    const photo = { contentType: 'image/jpeg', data: JPEG_B64 };
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: NAMED_SHOP_TEXT,
        place: SHOP_PLACE,
        photo,
        shopUsername: 'luna',
      }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      id: string;
      shopAccount?: { id: string; username: string; name: string };
    };
    expect(firstBody.shopAccount).toEqual({ id: 'shop-acc', username: 'luna', name: 'Luna' });
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: NAMED_SHOP_TEXT,
        place: SHOP_PLACE,
        photo,
        shopUsername: 'ada',
      }),
    });
    expect(second.status).toBe(200);
    const replay = (await second.json()) as {
      id: string;
      shopAccount?: { id: string; username: string; name: string };
    };
    expect(replay.id).toBe(firstBody.id);
    expect(replay.shopAccount).toEqual({ id: 'shop-acc', username: 'luna', name: 'Luna' });
    expect(setShop).not.toHaveBeenCalled();
    expect(await messages.listEdits(firstBody.id)).toEqual([]);
  });

  it('returns 503 and leaves no note when create throws', async () => {
    const auth = await namedStore('Ada');
    await withLuna(auth);
    const messages = new InMemoryMessageStore();
    vi.spyOn(messages, 'create').mockRejectedValue(new Error('boom'));
    warn.mockClear();
    const res = await mount(auth, messages).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: NAMED_SHOP_TEXT,
        place: SHOP_PLACE,
        shopUsername: 'luna',
      }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((event) => event['event'] === 'messages.create.failed')).toBe(
      true,
    );
    expect(await messages.listLatest(10)).toHaveLength(0);
  });

  it('assigns shopUsername from a multipart shop note', async () => {
    const auth = await namedStore('Ada');
    await withLuna(auth);
    const form = new FormData();
    form.set('text', NAMED_SHOP_TEXT);
    shopPlaceForm(form);
    form.set('shopUsername', '@Luna');
    const res = await mount(auth).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { shopAccount?: { username: string } };
    expect(created.shopAccount?.username).toBe('luna');
  });

  it('rejects a multipart shop username that is a file or not a shop note', async () => {
    const auth = await namedStore('Ada');
    const app = mount(auth);
    const fileForm = new FormData();
    fileForm.set('text', 'Cafe #21GiftsShop');
    fileForm.set('shopUsername', new File(['x'], 'name.txt', { type: 'text/plain' }));
    const fileRes = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: fileForm,
    });
    expect(fileRes.status).toBe(400);
    expect(await fileRes.json()).toEqual({ error: 'Username is not valid' });
    const plain = new FormData();
    plain.set('text', 'Hello');
    plain.set('shopUsername', 'luna');
    const plainRes = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: plain,
    });
    expect(plainRes.status).toBe(400);
    expect(await plainRes.json()).toEqual({ error: 'Only a shop note can set a shop account' });
  });

  it('returns 429 on a burst of posts', async () => {
    const limiter = new PostRateLimiter();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore: await staffStore('Ada'),
        now,
        postLimiter: limiter,
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const hit = async (): Promise<number> =>
      (
        await app.request('/messages', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'hi' }),
        })
      ).status;
    expect(await hit()).toBe(200);
    expect(await hit()).toBe(429);
  });

  it('returns 401 without an Authorization header', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for a non-Bearer scheme', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages', {
      method: 'POST',
      headers: { authorization: 'Basic abc', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for an empty bearer token', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer    ', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for an unknown token', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(401);
  });

  it('posts and then lists the message with hasPhoto false', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  hello world  ' }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as {
      id: string;
      name: string;
      text: string;
      createdAt: string;
      sats: number;
      payable: boolean;
      hasPhoto: boolean;
      hasVideo: boolean;
      videoContentType: string | null;
      role: string;
      accountId?: string;
    };
    expect(created.name).toBe('Ada');
    expect(created.text).toBe('hello world');
    expect(created.hasPhoto).toBe(false);
    expect(created.hasVideo).toBe(false);
    expect(created.videoContentType).toBeNull();
    expect(created.createdAt).toBe(new Date(now()).toISOString());
    expect(created.sats).toBe(0);
    expect(created.payable).toBe(false);
    expect(created.role).toBe('verified');
    expect(created.accountId).toBe('acc');
    expect(created).not.toHaveProperty('goalSats');
    expect(created).not.toHaveProperty('goalRepayable');
    expect(created.id.length).toBeGreaterThan(8);
    expect(created).not.toHaveProperty('via');

    const list = await app.request('/messages', { headers: AUTH });
    expect(list.status).toBe(200);
    const body = (await list.json()) as { messages: (typeof created & { replyCount: number })[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toEqual({ ...created, replyCount: 0 });
    expect(body.messages[0]).not.toHaveProperty('via');
    expect(body.messages[0]).not.toHaveProperty('goalSats');
  });

  it('posts a top-level note with goalSats 21000', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalSats: 21000 }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as { goalSats?: number };
    expect(created.goalSats).toBe(21000);
    expect(created).not.toHaveProperty('goalRepayable');
    expect(created).not.toHaveProperty('goalTermDays');
    const list = await app.request('/messages', { headers: AUTH });
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      messages: { goalSats?: number; goalRepayable?: true; goalTermDays?: number }[];
    };
    expect(body.messages[0]?.goalSats).toBe(21000);
    expect(body.messages[0]).not.toHaveProperty('goalRepayable');
    expect(body.messages[0]).not.toHaveProperty('goalTermDays');
  });

  it('posts a top-level note with goalSats and goalRepayable true', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'ask',
        goalSats: 21000,
        goalRepayable: true,
        goalTermDays: 30,
      }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as {
      goalSats?: number;
      goalRepayable?: true;
      goalTermDays?: number;
    };
    expect(created.goalSats).toBe(21000);
    expect(created.goalRepayable).toBe(true);
    expect(created.goalTermDays).toBe(30);
  });

  it('omits goalRepayable when JSON goalRepayable is null on an ask', async () => {
    const post = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalSats: 21000, goalRepayable: null }),
    });
    expect(post.status).toBe(200);
    const created = await post.json();
    expect(created).not.toHaveProperty('goalRepayable');
    expect(created).not.toHaveProperty('goalTermDays');
  });

  it('returns 400 when JSON goalRepayable is not true', async () => {
    const app = mount(await namedStore('Ada'));
    for (const goalRepayable of [false, 1, 'true', '']) {
      const res = await app.request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'ask', goalSats: 21000, goalRepayable }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Ask obligation must be true' });
    }
  });

  it('returns 400 when JSON goalRepayable is true without an ask', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalRepayable: true, goalTermDays: 30 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A repayment obligation needs an ask' });
  });

  it('posts a top-level note with goalSats, goalRepayable true, and goalTermDays 3650', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'ask',
        goalSats: 21000,
        goalRepayable: true,
        goalTermDays: 3650,
      }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as { goalTermDays?: number };
    expect(created.goalTermDays).toBe(3650);
  });

  it('returns 400 when JSON goalTermDays is not a whole number of days from 1 to 3650', async () => {
    const app = mount(await namedStore('Ada'));
    for (const goalTermDays of [0, 3651, 1.5, 'no']) {
      const res = await app.request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'ask',
          goalSats: 21000,
          goalRepayable: true,
          goalTermDays,
        }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Ask term must be a whole number of days from 1 to 3650',
      });
    }
  });

  it('returns 400 when JSON goalTermDays is set without goalRepayable', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalSats: 21000, goalTermDays: 30 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A repayment term needs a repayable ask' });
  });

  it('returns 400 when JSON goalRepayable is true without a term', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalSats: 21000, goalRepayable: true }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A repayable ask needs a term in days' });
  });

  it('posts a top-level note with a place pin', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'pin', place: { lat: 47.3, lng: 8.5, label: 'Zürich' } }),
    });
    expect(post.status).toBe(200);
    const body = (await post.json()) as { place?: { lat: number; lng: number; label: string } };
    expect(body.place).toEqual({ lat: 47.3, lng: 8.5, label: 'Zürich', address: null });
  });

  it('returns 400 when a shop note has no name', async () => {
    const messages = new InMemoryMessageStore();
    const app = mount(await namedStore('Ada'), messages);
    const named = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Shop #21GiftsShop', shopUsername: 'ada' }),
    });
    expect(named.status).toBe(400);
    expect(await named.json()).toEqual({ error: 'Shop name is required' });
    const bare = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Shop #21GiftsShop' }),
    });
    expect(bare.status).toBe(400);
    expect(await bare.json()).toEqual({ error: 'Shop name is required' });
    const form = new FormData();
    form.set('text', 'Shop #21GiftsShop');
    form.set('shopUsername', 'ada');
    const multipart = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(multipart.status).toBe(400);
    expect(await multipart.json()).toEqual({ error: 'Shop name is required' });
    expect(await messages.listLatest(10)).toHaveLength(0);
  });

  it('returns 400 when a JSON shop pin is missing a name, address, or description', async () => {
    const app = mount(await namedStore('Ada'));
    const address = {
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    };
    const unnamed = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop',
        place: { lat: 47.3, lng: 8.5, label: null, address },
      }),
    });
    expect(unnamed.status).toBe(400);
    expect(await unnamed.json()).toEqual({ error: 'Shop name is required' });

    const noAddress = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop',
        place: { lat: 47.3, lng: 8.5, label: 'Stall' },
      }),
    });
    expect(noAddress.status).toBe(400);
    expect(await noAddress.json()).toEqual({ error: 'Shop address is required' });

    const shortText = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Open #21GiftsShop',
        place: { lat: 47.3, lng: 8.5, label: 'Stall', address },
      }),
    });
    expect(shortText.status).toBe(400);
    expect(await shortText.json()).toEqual({
      error: 'Shop description must be 20 to 1000 characters and longer than the shop name',
    });
  });

  it('posts a complete JSON shop pin', async () => {
    const address = {
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    };
    const post = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop',
        place: { lat: 47.3, lng: 8.5, label: 'Stall', address },
        shopUsername: 'ada',
      }),
    });
    expect(post.status).toBe(200);
    expect(((await post.json()) as { place: unknown }).place).toEqual({
      lat: 47.3,
      lng: 8.5,
      label: 'Stall',
      address,
    });
  });

  it('omits place when JSON has no pin', async () => {
    const post = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'plain' }),
    });
    expect(post.status).toBe(200);
    expect(await post.json()).not.toHaveProperty('place');
  });

  it('returns 400 when JSON place is missing longitude', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'bad', place: { lat: 47.3 } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Place must be a latitude and longitude' });
  });

  it('returns 400 when JSON place label is too long', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'bad', place: { lat: 1, lng: 2, label: 'A'.repeat(81) } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Place label must be at most 80 characters' });
  });

  it('returns 400 when JSON goalSats is above the max', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalSats: 10_000_001 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Expected a JSON body with text and/or photo' });
  });

  it.each([0, 21.5])('returns 400 when JSON goalSats is %s', async (goalSats) => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalSats }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Expected a JSON body with text and/or photo' });
  });

  it('omits goalSats when JSON goalSats is null', async () => {
    const post = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask', goalSats: null }),
    });
    expect(post.status).toBe(200);
    expect(await post.json()).not.toHaveProperty('goalSats');
  });

  it('enqueues a forum push for other subscribed accounts, not the author', async () => {
    const authStore = await namedStore('Ada');
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/other',
      accountId: 'other',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/author',
      accountId: 'acc',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore,
        now,
        pushStore,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello living room' }),
    });
    expect(post.status).toBe(200);
    const claimed = await pushStore.claimPending(20, now() + 1, 60_000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.accountId).toBe('other');
    expect(claimed[0]?.type).toBe('forum');
  });

  it('still returns 200 when forum push enqueue throws', async () => {
    const authStore = await namedStore('Ada');
    const pushStore = new InMemoryPushStore();
    pushStore.enqueue = async () => {
      throw new Error('enqueue failed');
    };
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/other',
      accountId: 'other',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore,
        now,
        pushStore,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello living room' }),
    });
    expect(post.status).toBe(200);
    expect(parsedEvents(warn).some((e) => e['event'] === 'push.enqueue.failed')).toBe(true);
  });

  it('includes the session account role on POST', async () => {
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await authStore.updateAccount({ ...account, role: 'moderator' });
    const res = await mount(authStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { role: string };
    expect(body.role).toBe('moderator');
  });

  it('returns 409 when posting without a name after rules and name skip', async () => {
    const store = await rulesStore({ name: null, nameSkippedAt: now() });
    const res = await mount(store).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'missing_requirements',
      missing: ['name', 'username', 'lightning-address'],
    });
  });

  it('returns 409 when posting with a whitespace-only name', async () => {
    const res = await mount(await namedStore('   ')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'missing_requirements',
      missing: ['name', 'username', 'lightning-address'],
    });
  });

  it('returns 409 when posting with name and rules but no verified wallet', async () => {
    const store = await rulesStore({ name: 'Ada' });
    const res = await mount(store).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'missing_requirements',
      missing: ['lightning-address'],
    });
  });

  it('rejects invalid JSON', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Expected a JSON body with text and/or photo',
    });
  });

  it('rejects a body without text or photo', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Expected a JSON body with text and/or photo',
    });
  });

  it('rejects whitespace-only text without a photo', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters or include a photo`,
    });
  });

  it('rejects too-long text', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'A'.repeat(MESSAGE_MAX_LENGTH + 1) }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` });
  });

  it('rejects a tab in text', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello\tworld' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` });
  });

  it('returns 404 when inReplyTo is not a uuid', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'reply', inReplyTo: 'not-a-uuid' }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 when inReplyTo is a missing uuid', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'reply',
        inReplyTo: '00000000-0000-4000-8000-000000000001',
      }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('posts a reply to a top-level note via inReplyTo', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await staffStore('Ada'), messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as {
      text: string;
      sats: number;
      receivedSats: number;
      receivedAmountUsd: string | null;
    };
    expect(created.text).toBe('child');
    expect(created.sats).toBe(0);
    expect(created.receivedSats).toBe(0);
    expect(created.receivedAmountUsd).toBeNull();
    const replies = await messageStore.listReplies(parentId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.parentId).toBe(parentId);
    expect(replies[0]?.text).toBe('child');
  });

  it('returns 400 when a reply sends goalRepayable', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await namedStore('Ada'), messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'child',
        inReplyTo: parentId,
        goalRepayable: true,
        goalTermDays: 30,
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A reply cannot ask for a goal' });
    expect(await messageStore.listReplies(parentId)).toEqual([]);
  });

  it('returns 400 when a reply sends goalTermDays', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await namedStore('Ada'), messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId, goalTermDays: 30 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A reply cannot ask for a goal' });
    expect(await messageStore.listReplies(parentId)).toEqual([]);
  });

  it('returns 400 when a reply asks for a goal', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await namedStore('Ada'), messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId, goalSats: 21000 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A reply cannot ask for a goal' });
    expect(await messageStore.listReplies(parentId)).toEqual([]);
  });

  it('returns 400 when a reply includes a place', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await namedStore('Ada'), messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'child',
        inReplyTo: parentId,
        place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null },
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A reply cannot include a place' });
    expect(await messageStore.listReplies(parentId)).toEqual([]);
  });

  it('returns 403 when a basis account replies without paying', async () => {
    const authStore = await namedStore('Ada');
    const poster = await authStore.getAccount('acc');
    expect(poster).toBeDefined();
    await authStore.updateAccount({ ...poster!, role: 'basis' });
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(authStore, messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'A reply needs a Bitcoin payment' });
    expect(await messageStore.listReplies(parentId)).toEqual([]);
  });

  it('returns 403 when a member below verified replies unpaid to someone else', async () => {
    const authStore = await namedStore('Ada');
    const poster = await authStore.getAccount('acc');
    expect(poster).toBeDefined();
    await authStore.updateAccount({ ...poster!, role: 'basis' });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'other',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(authStore, messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'A reply needs a Bitcoin payment' });
    expect(await messageStore.listReplies(parentId)).toEqual([]);
  });

  it('lets a verified account reply without paying', async () => {
    const authStore = await namedStore('Ada');
    const acc = await authStore.getAccount('acc');
    expect(acc).toBeDefined();
    if (acc === undefined) {
      throw new Error('expected account');
    }
    await authStore.updateAccount({ ...acc, role: 'verified' });
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(authStore, messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        inReplyTo: parentId,
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    expect(await messageStore.listReplies(parentId)).toHaveLength(1);
  });

  it('lets a moderator reply without paying', async () => {
    const authStore = await namedStore('Ada');
    const acc = await authStore.getAccount('acc');
    expect(acc).toBeDefined();
    if (acc === undefined) {
      throw new Error('expected account');
    }
    await authStore.updateAccount({ ...acc, role: 'moderator' });
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(authStore, messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'bless you', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    expect(await messageStore.listReplies(parentId)).toHaveLength(1);
  });

  it('lets a founder reply without paying', async () => {
    const authStore = await namedStore('Ada');
    const acc = await authStore.getAccount('acc');
    expect(acc).toBeDefined();
    if (acc === undefined) {
      throw new Error('expected account');
    }
    await authStore.updateAccount({ ...acc, role: 'founder' });
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(authStore, messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'bless you', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    expect(await messageStore.listReplies(parentId)).toHaveLength(1);
  });

  it('notifies a subscribed parent of a forum reply', async () => {
    const authStore = await staffStore('Ada');
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const notificationStore = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/parent',
      accountId: 'parent',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    const listed = await notificationStore.listByRecipient('parent', 10);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.type).toBe('forum_reply');
    expect(listed[0]?.text).toBe('child');
    const claimed = await pushStore.claimPending(10, now() + 1, 60_000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.accountId).toBe('parent');
    expect(JSON.parse(claimed[0]?.payload ?? '{}')).toMatchObject({
      title: 'Ada',
      body: 'child',
      url: `/messages/${listed[0]?.replyId}`,
      tag: `forum_reply:${listed[0]?.replyId}`,
    });
  });

  it('creates a forum_post notification for other bell subscribers', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    const notificationStore = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/other',
      accountId: 'other',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello living room' }),
    });
    expect(res.status).toBe(200);
    const listed = await notificationStore.listByRecipient('other', 10);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.type).toBe('forum_post');
    expect(listed[0]?.text).toBe('hello living room');
    expect(await notificationStore.listByRecipient('acc', 10)).toEqual([]);
  });

  it('gives a marked account only forum_mention and a subscriber only forum_post', async () => {
    const authStore = await namedStore('Ada');
    await authStore.createAccount({
      id: 'marked',
      linkingKey: null,
      role: 'basis',
      name: 'Marked',
      username: 'marked',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'c'.repeat(64),
      createdAt: 1_000_002,
      rulesAgreedAt: now(),
    });
    await authStore.createAccount({
      id: 'sub',
      linkingKey: null,
      role: 'basis',
      name: 'Sub',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'd'.repeat(64),
      createdAt: 1_000_003,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const notificationStore = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/marked',
      accountId: 'marked',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/sub',
      accountId: 'sub',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello @marked' }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    const markedRows = await notificationStore.listByRecipient('marked', 10);
    expect(markedRows.map((row) => row.type)).toEqual(['forum_mention']);
    const subRows = await notificationStore.listByRecipient('sub', 10);
    expect(subRows.map((row) => row.type)).toEqual(['forum_post']);
    expect(await notificationStore.listByRecipient('acc', 10)).toEqual([]);
    const claimed = await pushStore.claimPending(10, now() + 1, 60_000);
    expect(claimed).toHaveLength(2);
    const byAccount = Object.fromEntries(
      claimed.map((row) => [row.accountId, JSON.parse(row.payload) as { tag: string }]),
    );
    expect(byAccount['marked']?.tag).toBe(`forum_mention:${created.id}`);
    expect(byAccount['sub']?.tag).toBe(`forum_post:${created.id}`);
  });

  it('gives a marked parent only forum_mention and a subscriber only forum_reply', async () => {
    const authStore = await staffStore('Ada');
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      username: 'pat',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    await authStore.createAccount({
      id: 'sub',
      linkingKey: null,
      role: 'basis',
      name: 'Sub',
      location: null,
      forumLawsDismissed: false,
      viewKey: 'd'.repeat(64),
      createdAt: 1_000_003,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const notificationStore = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/parent',
      accountId: 'parent',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/sub',
      accountId: 'sub',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '@pat', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    expect((await notificationStore.listByRecipient('parent', 10)).map((row) => row.type)).toEqual([
      'forum_mention',
    ]);
    expect((await notificationStore.listByRecipient('sub', 10)).map((row) => row.type)).toEqual([
      'forum_reply',
    ]);
  });

  it('skips a self-replier when they are the only subscriber', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const notificationStore = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/acc',
      accountId: 'acc',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(await namedStore('Ada'), messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    expect(await notificationStore.listByRecipient('acc', 10)).toEqual([]);
    expect(await pushStore.claimPending(10, now() + 1, 60_000)).toEqual([]);
  });

  it('still returns 200 when reply notify throws', async () => {
    const authStore = await staffStore('Ada');
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const notificationStore = new InMemoryNotificationStore();
    notificationStore.create = async () => {
      throw new Error('boom');
    };
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/parent',
      accountId: 'parent',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.reply.notify.failed')).toBe(
      true,
    );
  });

  it('rejects an unpaid reply to a Damus-only parent', async () => {
    const authStore = await namedStore('Ada');
    const poster = await authStore.getAccount('acc');
    expect(poster).toBeDefined();
    await authStore.updateAccount({ ...poster!, role: 'basis' });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const notificationStore = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/acc',
      accountId: 'acc',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'A reply needs a Bitcoin payment' });
    expect(await notificationStore.listByRecipient('acc', 10)).toEqual([]);
    expect(await pushStore.claimPending(10, now() + 1, 60_000)).toEqual([]);
  });

  it('enqueues a reply push without a notification store', async () => {
    const authStore = await staffStore('Ada');
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/parent',
      accountId: 'parent',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, { pushStore }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    const claimed = await pushStore.claimPending(10, now() + 1, 60_000);
    expect(claimed).toHaveLength(1);
    expect(JSON.parse(claimed[0]?.payload ?? '{}')).toMatchObject({
      title: 'Ada',
      body: 'child',
      url: `/messages/${claimed[0]?.messageId}`,
      tag: `forum_reply:${claimed[0]?.messageId}`,
    });
  });

  it('creates a notification for a photo-only reply with empty text', async () => {
    const authStore = await staffStore('Ada');
    await authStore.createAccount({
      id: 'parent',
      linkingKey: null,
      role: 'basis',
      name: 'Pat',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const notificationStore = new InMemoryNotificationStore();
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/parent',
      accountId: 'parent',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const res = await mount(authStore, messageStore, {
      notificationStore,
      pushStore,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        inReplyTo: parentId,
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const listed = await notificationStore.listByRecipient('parent', 10);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.text).toBe('');
  });

  it('returns 404 when inReplyTo is a nested reply', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const childId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: childId,
      accountId: 'acc',
      name: 'Ada',
      text: 'child',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    const res = await mount(await namedStore('Ada'), messageStore).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'nested', inReplyTo: childId }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(await messageStore.listReplies(childId)).toHaveLength(0);
  });

  it('posts a photo-only message and serves the bytes', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as {
      id: string;
      text: string;
      hasPhoto: boolean;
    };
    expect(created.text).toBe('');
    expect(created.hasPhoto).toBe(true);

    const list = await app.request('/messages', { headers: AUTH });
    expect(list.status).toBe(200);
    const body = (await list.json()) as { messages: Array<{ hasPhoto: boolean }> };
    expect(body.messages[0]?.hasPhoto).toBe(true);

    const photo = await app.request(`/messages/${created.id}/photo`, { headers: AUTH });
    expect(photo.status).toBe(200);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(photo.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(JPEG_BYTES);
  });

  it('posts text together with a photo and serves both', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: '  hello with photo  ',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as {
      id: string;
      text: string;
      hasPhoto: boolean;
    };
    expect(created.text).toBe('hello with photo');
    expect(created.hasPhoto).toBe(true);

    const list = await app.request('/messages', { headers: AUTH });
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      messages: Array<{ id: string; text: string; hasPhoto: boolean }>;
    };
    expect(body.messages[0]).toMatchObject({
      id: created.id,
      text: 'hello with photo',
      hasPhoto: true,
      photoCount: 1,
    });

    const photo = await app.request(`/messages/${created.id}/photo`, { headers: AUTH });
    expect(photo.status).toBe(200);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(JPEG_BYTES);
  });

  it('keeps a civil capture time and stores junk as null', async () => {
    const auth = await namedStore('Ada');
    const post = async (body: unknown): Promise<Record<string, unknown>> => {
      const res = await mount(auth).request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };
    const kept = await post({
      text: 'kept',
      photo: {
        contentType: 'image/jpeg',
        data: JPEG_B64,
        takenAt: '2026-09-22T11:40:00+08:00',
      },
    });
    expect(kept['photoTakenAts']).toEqual(['2026-09-22T11:40:00+08:00']);
    expect(kept['photoTakenAt']).toBe('2026-09-22T11:40:00+08:00');
    for (const takenAt of ['2026-09-22T11:40:00Z', '2026-02-31T12:00:00', 20250607]) {
      const junk = await post({
        text: `junk-${String(takenAt)}`,
        photo: { contentType: 'image/jpeg', data: JPEG_B64, takenAt },
      });
      expect(junk['photoTakenAts']).toEqual([null]);
      expect(junk['photoTakenAt']).toBeNull();
    }
    const pair = await post({
      text: 'pair',
      photos: [
        {
          contentType: 'image/jpeg',
          data: JPEG_B64,
          takenAt: '2026-09-22T11:40:00+08:00',
        },
        { contentType: 'image/jpeg', data: JPEG2_B64, takenAt: null },
      ],
    });
    expect(pair['photoTakenAts']).toEqual(['2026-09-22T11:40:00+08:00', null]);
    expect(pair).not.toHaveProperty('photoTakenAt');
  });

  it('collapses a repeated photo+text post to the same id without 429', async () => {
    const limiter = new PostRateLimiter();
    const store = new InMemoryMessageStore();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store,
        authStore: await namedStore('Ada'),
        now,
        postLimiter: limiter,
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const body = JSON.stringify({
      text: 'same caption',
      photo: { contentType: 'image/jpeg', data: JPEG_B64 },
    });
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { id: string; payable: boolean };
    expect(firstJson.payable).toBe(false);
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as Record<string, unknown>;
    expect(secondJson['id']).toBe(firstJson.id);
    expect(secondJson['payable']).toBe(false);
    expect(secondJson).not.toHaveProperty('contentFp');
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('collapses a repeated photos gallery post to the same id without 429', async () => {
    const limiter = new PostRateLimiter();
    const store = new InMemoryMessageStore();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store,
        authStore: await namedStore('Ada'),
        now,
        postLimiter: limiter,
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const body = JSON.stringify({
      text: 'same caption',
      photos: [
        { contentType: 'image/jpeg', data: JPEG_B64 },
        { contentType: 'image/jpeg', data: JPEG2_B64 },
      ],
    });
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { id: string; payable: boolean };
    expect(firstJson.payable).toBe(false);
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as Record<string, unknown>;
    expect(secondJson['id']).toBe(firstJson.id);
    expect(secondJson['payable']).toBe(false);
    expect(secondJson).not.toHaveProperty('contentFp');
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('rejects a repeated photo when the place pin differs', async () => {
    const store = new InMemoryMessageStore();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store,
        authStore: await namedStore('Ada'),
        now,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'same caption',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(first.status).toBe(200);
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'same caption',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
        place: { lat: 47.3, lng: 8.5, label: 'Stall' },
      }),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'A live note with this media already exists' });
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('collapses onto a signed note as payable when the account has a verified wallet', async () => {
    const store = new InMemoryMessageStore();
    const seeded = await store.create(
      {
        id: 'signed-collapse',
        accountId: 'acc',
        name: 'Ada',
        text: 'signed caption',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    const eventId = 'ee'.repeat(32);
    expect(await store.updateSignedEvent(seeded.id, eventId, { id: eventId, kind: 1 })).toBe(true);
    const app = mount(await namedStore('Ada'), store, { lnurlServer: LNURL_SERVER });
    const res = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'signed caption',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; payable: boolean };
    expect(body.id).toBe(seeded.id);
    expect(body.payable).toBe(true);
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('creates a new row when the same photo has a different caption', async () => {
    let clock = now();
    const store = new InMemoryMessageStore();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store,
        authStore: await namedStore('Ada'),
        now: () => clock,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'caption-a',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(first.status).toBe(200);
    const firstId = ((await first.json()) as { id: string }).id;
    clock += 11_000;
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'caption-b',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(second.status).toBe(200);
    const secondId = ((await second.json()) as { id: string }).id;
    expect(secondId).not.toBe(firstId);
    expect(await store.listLatest(10)).toHaveLength(2);
  });

  it('collapses a repeated reply photo to the same id with replyCount 1', async () => {
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const app = mount(await namedStore('Ada'), messageStore);
    const body = JSON.stringify({
      text: 'reply pic',
      inReplyTo: parentId,
      photo: { contentType: 'image/jpeg', data: JPEG_B64 },
    });
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(first.status).toBe(200);
    const firstId = ((await first.json()) as { id: string }).id;
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as { id: string; payable: boolean };
    expect(secondJson.id).toBe(firstId);
    expect(secondJson.payable).toBe(false);
    expect(await messageStore.listReplies(parentId)).toHaveLength(1);
    const listed = await messageStore.listLatest(10);
    expect(listed.find((row) => row.id === parentId)?.replyCount).toBe(1);
  });

  it('does not enqueue a second forum push on photo replay', async () => {
    const authStore = await namedStore('Ada');
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/other',
      accountId: 'other',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore,
        now,
        pushStore,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const body = JSON.stringify({
      text: 'push photo',
      photo: { contentType: 'image/jpeg', data: JPEG_B64 },
    });
    expect(
      (
        await app.request('/messages', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request('/messages', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body,
        })
      ).status,
    ).toBe(200);
    const claimed = await pushStore.claimPending(20, now() + 1, 60_000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.type).toBe('forum');
  });

  it('pings spend once on a top-level post', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const res = await mount(await staffStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
  });

  it.each([
    [499, 0],
    [500, 1],
  ])(
    'needs half the daily grant in shop payments before the spend ping (%i sats)',
    async (sats, pings) => {
      const spendPing = {
        ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
      };
      // On the grant gate day, so the funding and shop-payment gates apply.
      const gateNow = Date.parse(`${FUNDING_REQUIRED_FROM_UTC}T12:00:00.000Z`);
      const auth = await namedStore('Ada');
      await auth.createSession({ token: 'tok', accountId: 'acc', createdAt: gateNow });
      const res = await mount(auth, new InMemoryMessageStore(), {
        now: () => gateNow,
        spendPing,
        lnurlServer: LNURL_SERVER,
        fundingStore: admittedFunding(),
        recoveryShareRequiredFrom: null,
        walletTransfers: {
          hasShopPayment: async (_id, _from, _to, minSats = 1) => sats >= minSats,
        },
        rosterStore: { get: async () => ({ paymentsEnabled: true, recipients: [] }) as never },
        fxSpot: {
          latest: async () => ({
            asOf: '2026-11-16T00:00:00.000Z',
            source: 'test',
            rates: { USD: '100000' },
          }),
        },
      }).request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'hello',
          photo: { contentType: 'image/jpeg', data: JPEG_B64 },
        }),
      });
      expect(res.status).toBe(200);
      // The verified poster also gets the welcome ping; only the daily one counts.
      expect(spendPing.ping.mock.calls.filter((call) => call[2] === 'daily')).toHaveLength(pings);
    },
  );

  it('does not ping spend when the poster has no receiving address', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const res = await mount(await staffStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      fundingStore: admittedFunding(),
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    expect(spendPing.ping).not.toHaveBeenCalled();
  });

  it('does not ping spend on a reply', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await staffStore('Ada'), messageStore, {
      spendPing,
      lnurlServer: LNURL_SERVER,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'child', inReplyTo: parentId }),
    });
    expect(res.status).toBe(200);
    expect(spendPing.ping).not.toHaveBeenCalled();
  });

  it('does not ping spend a second time on photo replay', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const app = mount(await staffStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
    });
    const body = JSON.stringify({
      text: 'push photo',
      photo: { contentType: 'image/jpeg', data: JPEG_B64 },
    });
    const first = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(first.status).toBe(200);
    const created = (await first.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
    const second = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body,
    });
    expect(second.status).toBe(200);
    expect(((await second.json()) as { id: string }).id).toBe(created.id);
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
  });

  it('skips spend ping when the poster is not funding-eligible', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const gateNow = Date.parse(`${FUNDING_REQUIRED_FROM_UTC}T12:00:00.000Z`);
    const auth = await namedStore('Ada');
    await auth.createSession({ token: 'tok', accountId: 'acc', createdAt: gateNow });
    const res = await mount(auth, new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      now: () => gateNow,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    expect(res.status).toBe(200);
    expect(spendPing.ping).not.toHaveBeenCalled();
    expect(
      parsedEvents(warn).some(
        (e) => e['event'] === 'spend.ping.skipped' && e['reason'] === 'not_eligible',
      ),
    ).toBe(true);
  });

  it('skips spend ping for an admitted poster without a recovery share', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const gateNow = Date.parse(`${FUNDING_REQUIRED_FROM_UTC}T12:00:00.000Z`);
    const auth = await namedStore('Ada');
    await auth.createSession({ token: 'tok', accountId: 'acc', createdAt: gateNow });
    const res = await mount(auth, new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
      recoveryShareRequiredFrom: FUNDING_REQUIRED_FROM_UTC,
      now: () => gateNow,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    expect(res.status).toBe(200);
    expect(spendPing.ping).not.toHaveBeenCalled();
    expect(
      parsedEvents(warn).some(
        (e) => e['event'] === 'spend.ping.skipped' && e['reason'] === 'not_eligible',
      ),
    ).toBe(true);
  });

  it.each([
    ['the day before the start day', '2026-10-02'],
    ['an unset start day', null],
  ])('daily-pings an admitted poster without a share on %s', async (_label, requiredFrom) => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const gateNow = Date.parse(`${FUNDING_REQUIRED_FROM_UTC}T12:00:00.000Z`);
    const auth = await namedStore('Ada');
    await auth.createSession({ token: 'tok', accountId: 'acc', createdAt: gateNow });
    const res = await mount(auth, new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
      recoveryShareRequiredFrom: requiredFrom,
      now: () => gateNow,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
  });

  it('daily-pings an admitted poster with a recovery share', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const gateNow = Date.parse(`${FUNDING_REQUIRED_FROM_UTC}T12:00:00.000Z`);
    const auth = await namedStore('Ada');
    await storeRecoveryShare(auth, 'acc', walletKeyFor('acc'));
    await auth.createSession({ token: 'tok', accountId: 'acc', createdAt: gateNow });
    const res = await mount(auth, new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
      now: () => gateNow,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
    expect(
      parsedEvents(warn).some(
        (e) => e['event'] === 'spend.ping.skipped' && e['reason'] === 'not_eligible',
      ),
    ).toBe(false);
  });

  it('returns 200 on a top-level post when spendPing is omitted', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    expect(res.status).toBe(200);
  });

  it('still returns 200 when spendPing.ping throws', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string) => {
        throw new Error('ping boom');
      }),
    };
    const res = await mount(await staffStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
    expect(parsedEvents(warn).some((e) => e['event'] === 'spend.ping.failed')).toBe(true);
  });

  it('skips spend ping when a top-level post has no media', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const res = await mount(await staffStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    expect(res.status).toBe(200);
    expect(spendPing.ping).not.toHaveBeenCalled();
    expect(
      parsedEvents(warn).some(
        (e) => e['event'] === 'spend.ping.skipped' && e['reason'] === 'no_media',
      ),
    ).toBe(true);
  });

  it('pings spend once on a top-level post with extra stills only', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const res = await mount(await staffStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photos: [{ contentType: 'image/jpeg', data: JPEG_B64 }],
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
  });

  it('pings spend once on a multipart video top-level post', async () => {
    const spendPing = { ping: vi.fn(async (_address: string, _messageId: string) => undefined) };
    const mp4 = (): Uint8Array => {
      const bytes = new Uint8Array(32);
      bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
      return bytes;
    };
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    form.set('poster', new File([JPEG_BYTES], 'poster.jpg', { type: 'image/jpeg' }));
    const res = await mount(await staffStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
    }).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
  });

  it('pings spend daily and welcome on a verified top-level JPEG', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const res = await mount(await namedStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(2);
    expect(spendPing.ping).toHaveBeenNthCalledWith(1, 'ada@example.test', created.id, 'welcome');
    expect(spendPing.ping).toHaveBeenNthCalledWith(
      2,
      'ada@example.test',
      created.id,
      'daily',
      'none',
    );
  });

  it('does not welcome-ping spend on a verified text-only post', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const res = await mount(await namedStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    expect(res.status).toBe(200);
    expect(spendPing.ping).not.toHaveBeenCalled();
    expect(spendPing.ping).not.toHaveBeenCalledWith(
      'ada@example.test',
      expect.anything(),
      'welcome',
    );
  });

  it('welcome-pings an existing About-me photo when the new post is text', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const auth = await namedStore('Ada');
    const existing = await auth.getAccount('acc');
    expect(existing).toBeDefined();
    if (existing === undefined) {
      throw new Error('expected account');
    }
    const photoId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create(
      {
        id: photoId,
        accountId: 'acc',
        name: 'Ada',
        text: 'about',
        createdAt: new Date(now() - 1_000),
        hasPhoto: true,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    await auth.updateAccount({ ...existing, profileMessageId: photoId });
    const res = await mount(auth, messageStore, { spendPing, lnurlServer: LNURL_SERVER }).request(
      '/messages',
      {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello again' }),
      },
    );
    expect(res.status).toBe(200);
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith('ada@example.test', photoId, 'welcome');
  });

  it('does not welcome-ping spend on a verified reply', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const messageStore = new InMemoryMessageStore();
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await messageStore.create({
      id: parentId,
      accountId: 'parent',
      name: 'Pat',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await namedStore('Ada'), messageStore, {
      spendPing,
      lnurlServer: LNURL_SERVER,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'child',
        inReplyTo: parentId,
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    expect(spendPing.ping).not.toHaveBeenCalled();
    expect(spendPing.ping).not.toHaveBeenCalledWith(
      'ada@example.test',
      expect.anything(),
      'welcome',
    );
  });

  it('does not welcome-ping spend on a founder top-level JPEG', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const auth = await namedStore('Ada');
    const existing = await auth.getAccount('acc');
    expect(existing).toBeDefined();
    if (existing === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...existing, role: 'founder' });
    const res = await mount(auth, new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      fundingStore: admittedFunding(),
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith(
      'ada@example.test',
      created.id,
      'daily',
      'admitted',
    );
    expect(spendPing.ping).not.toHaveBeenCalledWith('ada@example.test', created.id, 'welcome');
  });

  it('welcome-pings spend when a verified poster is not funding-eligible', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => undefined),
    };
    const gateNow = Date.parse(`${FUNDING_REQUIRED_FROM_UTC}T12:00:00.000Z`);
    const auth = await namedStore('Ada');
    await auth.createSession({ token: 'tok', accountId: 'acc', createdAt: gateNow });
    const res = await mount(auth, new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
      now: () => gateNow,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(1);
    expect(spendPing.ping).toHaveBeenCalledWith('ada@example.test', created.id, 'welcome');
    expect(spendPing.ping).not.toHaveBeenCalledWith('ada@example.test', created.id);
    expect(
      parsedEvents(warn).some(
        (e) => e['event'] === 'spend.ping.skipped' && e['reason'] === 'not_eligible',
      ),
    ).toBe(true);
  });

  it('still welcome-pings when the daily spend ping throws', async () => {
    const spendPing = {
      ping: vi.fn(async (_address: string, _messageId: string, _kind?: string) => {
        throw new Error('ping boom');
      }),
    };
    const res = await mount(await namedStore('Ada'), new InMemoryMessageStore(), {
      spendPing,
      lnurlServer: LNURL_SERVER,
    }).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hello',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    expect(spendPing.ping).toHaveBeenCalledTimes(2);
    expect(spendPing.ping).toHaveBeenNthCalledWith(1, 'ada@example.test', created.id, 'welcome');
    expect(spendPing.ping).toHaveBeenNthCalledWith(
      2,
      'ada@example.test',
      created.id,
      'daily',
      'none',
    );
    expect(parsedEvents(warn).some((e) => e['event'] === 'spend.ping.failed')).toBe(true);
  });

  it('returns 503 when findLiveByAccountContent throws', async () => {
    const base = new InMemoryMessageStore();
    const store: MessageStore = {
      ...base,
      listLatest: (limit) => base.listLatest(limit),
      listFeed: (query) => base.listFeed(query),
      listDebug: (limit) => base.listDebug(limit),
      postCountsByUtcDay: () => base.postCountsByUtcDay(),
      listHidden: (limit) => base.listHidden(limit),
      listIdsByPrefix: (prefix) => base.listIdsByPrefix(prefix),
      listPlaces: (limit) => base.listPlaces(limit),
      listShopPins: (limit) => base.listShopPins(limit),
      listLiveAssignedShops: () => base.listLiveAssignedShops(),
      listDirectChildren: (parentId) => base.listDirectChildren(parentId),
      listChildIds: (parentId) => base.listChildIds(parentId),
      listReplies: (parentId, limit, includeHidden) =>
        base.listReplies(parentId, limit, includeHidden),
      listRecentReplies: (limit) => base.listRecentReplies(limit),
      create: (row, photo, video) => base.create(row, photo, video),
      findLiveByAccountContent: async () => {
        throw new Error('find boom');
      },
      accountHasLivePost: (accountId, excludeId) => base.accountHasLivePost(accountId, excludeId),
      accountHasLiveTopLevelPost: (accountId, excludeId) =>
        base.accountHasLiveTopLevelPost(accountId, excludeId),
      accountHasTopLevelPost: (accountId, excludeId) =>
        base.accountHasTopLevelPost(accountId, excludeId),
      createFirstPost: (row, excludeId) => base.createFirstPost(row, excludeId),
      accountHasLiveTopLevelMediaPost: (accountId, excludeId) =>
        base.accountHasLiveTopLevelMediaPost(accountId, excludeId),
      latestLiveTopLevelMediaId: (accountId) => base.latestLiveTopLevelMediaId(accountId),
      accountHasWelcomeGift: (accountId, platformAccountId) =>
        base.accountHasWelcomeGift(accountId, platformAccountId),
      countByAccount: (accountId) => base.countByAccount(accountId),
      countByPubkey: (pubkey) => base.countByPubkey(pubkey),
      countAttributedReplies: (parentId) => base.countAttributedReplies(parentId),
      listPostsByAccount: (accountId, limit) => base.listPostsByAccount(accountId, limit),
      listPostsByPubkey: (pubkey, limit) => base.listPostsByPubkey(pubkey, limit),
      countShopsByAccount: (accountId) => base.countShopsByAccount(accountId),
      listShopsByAccount: (accountId, limit) => base.listShopsByAccount(accountId, limit),
      countShopsByPubkey: (pubkey) => base.countShopsByPubkey(pubkey),
      listShopsByPubkey: (pubkey, limit) => base.listShopsByPubkey(pubkey, limit),
      countCreditsByAccount: (accountId) => base.countCreditsByAccount(accountId),
      listCreditsByAccount: (accountId, limit) => base.listCreditsByAccount(accountId, limit),
      countCreditsByPubkey: (pubkey) => base.countCreditsByPubkey(pubkey),
      listCreditsByPubkey: (pubkey, limit) => base.listCreditsByPubkey(pubkey, limit),
      listRepliesByAccount: (accountId, limit) => base.listRepliesByAccount(accountId, limit),
      listRepliesByPubkey: (pubkey, limit) => base.listRepliesByPubkey(pubkey, limit),
      getPhoto: (id) => base.getPhoto(id),
      getExtraPhoto: (id, index) => base.getExtraPhoto(id, index),
      listExtraPhotos: (id) => base.listExtraPhotos(id),
      getPhotoContentTypes: (id) => base.getPhotoContentTypes(id),
      getPhotoSet: (id) => base.getPhotoSet(id),
      deleteById: (id) => base.deleteById(id),
      markDeleted: (id, at, by) => base.markDeleted(id, at, by),
      markUndeleted: (id) => base.markUndeleted(id),
      setPlace: (...args) => base.setPlace(...args),
      setShopAccount: (...args) => base.setShopAccount(...args),
      appendEdit: (row) => base.appendEdit(row),
      listEdits: (messageId) => base.listEdits(messageId),
      getById: (id) => base.getById(id),
      getByIds: (ids) => base.getByIds(ids),
      getByEventId: (eventId) => base.getByEventId(eventId),
      listPublishedEventIds: (limit) => base.listPublishedEventIds(limit),
      claimUnsigned: (limit, nowMs, leaseMs) => base.claimUnsigned(limit, nowMs, leaseMs),
      claimUnpublished: (limit, nowMs, leaseMs) => base.claimUnpublished(limit, nowMs, leaseMs),
      listPendingSigned: (limit) => base.listPendingSigned(limit),
      clearSignedEvent: (id, expected) => base.clearSignedEvent(id, expected),
      listSignedMissingPhoto: (limit) => base.listSignedMissingPhoto(limit),
      listSignedMissingVideo: (limit) => base.listSignedMissingVideo(limit),
      listSignedMissingHashtags: (limit) => base.listSignedMissingHashtags(limit),
      resetSignedEvent: (id, expected) => base.resetSignedEvent(id, expected),
      updateText: (...args) => base.updateText(...args),
      updatePhoto: (id, photo) => base.updatePhoto(id, photo),
      updateSignedEvent: (id, eventId, nostrEvent) =>
        base.updateSignedEvent(id, eventId, nostrEvent),
      updatePublishState: (id, state, epoch) => base.updatePublishState(id, state, epoch),
      addSats: (id, extra, delta) => base.addSats(id, extra, delta),
      addReceivedSats: (id, extra, delta) => base.addReceivedSats(id, extra, delta),
      claimZapPayment: (hash, receiptId, at) => base.claimZapPayment(hash, receiptId, at),
      zapPaymentReceiptId: (hash) => base.zapPaymentReceiptId(hash),
      recordZapReceipt: (receiptId, messageId, sats, delta) =>
        base.recordZapReceipt(receiptId, messageId, sats, delta),
      recordInvoiceAttempt: (row) => base.recordInvoiceAttempt(row),
      heartStats: (ids, viewer) => base.heartStats(ids, viewer),
      heartSenders: (id) => base.heartSenders(id),
      listInvoiceAttempts: (limit) => base.listInvoiceAttempts(limit),
      listInvoiceAttemptsForMessage: (messageId) => base.listInvoiceAttemptsForMessage(messageId),
      listRecentOkInvoiceAttempts: (since, limit) => base.listRecentOkInvoiceAttempts(since, limit),
      recordZapIngest: (row) => base.recordZapIngest(row),
      listZapIngests: (limit) => base.listZapIngests(limit),
      findOkInvoiceByPaymentHash: (hash) => base.findOkInvoiceByPaymentHash(hash),
      findOkInvoiceByDescription: (messageId, description) =>
        base.findOkInvoiceByDescription(messageId, description),
      listCreditPayers: (messageId) => base.listCreditPayers(messageId),
      previewCreditPayerSnapshot: (messageId, currency, through) =>
        base.previewCreditPayerSnapshot(messageId, currency, through),
      sumUnassignedCreditSats: (messageId) => base.sumUnassignedCreditSats(messageId),
      listRepayments: (messageId) => base.listRepayments(messageId),
      listLoanLedger: (accountId) => base.listLoanLedger(accountId),
      markRepaymentPaid: (row) => base.markRepaymentPaid(row),
      listRepaymentParts: (messageId) => base.listRepaymentParts(messageId),
      withAccountLocks: (accountIds, run) => base.withAccountLocks(accountIds, () => run(store)),
      withMessageLock: (messageId, run) => base.withMessageLock(messageId, run),
      withRepaymentLock: (messageId, dayIndex, recipientAccountId, run) =>
        base.withRepaymentLock(messageId, dayIndex, recipientAccountId, run),
      markRepaymentPartPaid: (row) => base.markRepaymentPartPaid(row),
      isClaimOnlyRepaymentInvoice: (paymentHash, identity) =>
        base.isClaimOnlyRepaymentInvoice(paymentHash, identity),
      settleRepaymentPayment: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPayment(paymentHash, receiptEventId, claimedAt, settlement),
      settleRepaymentPaymentLocked: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPaymentLocked(paymentHash, receiptEventId, claimedAt, settlement),
      closeCredit: (messageId, at) => base.closeCredit(messageId, at),
      findOkInvoiceByPr: (pr) => base.findOkInvoiceByPr(pr),
      updateZapReceiptGift: (...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>) =>
        base.updateZapReceiptGift(...args),
      getZapReceiptGift: (id) => base.getZapReceiptGift(id),
      listZapReceiptsAwaitingGiftReply: (limit) => base.listZapReceiptsAwaitingGiftReply(limit),
      listInvoiceAttemptsForPayer: (payerAccountId) =>
        base.listInvoiceAttemptsForPayer(payerAccountId),
      listIndexedZapIngests: () => base.listIndexedZapIngests(),
      listAuthoredMessages: (accountId) => base.listAuthoredMessages(accountId),
      listFundedCredits: () => base.listFundedCredits(),
      listOpenConversationZapEventIds: () => base.listOpenConversationZapEventIds(),
      replacePhotos: (id, photos) => base.replacePhotos(id, photos),
      attributeZapReceipt: (receiptEventId, attribution) =>
        base.attributeZapReceipt(receiptEventId, attribution),
      recordZapper: (pubkey, receiptEventId, at) => base.recordZapper(pubkey, receiptEventId, at),
      listZapperPubkeys: () => base.listZapperPubkeys(),
      listZappers: (limit) => base.listZappers(limit),
      blockPubkeyAndHideRows: (pubkey, at, byAccountId, messageId) =>
        base.blockPubkeyAndHideRows(pubkey, at, byAccountId, messageId),
      unblockPubkeyByMessage: (messageId) => base.unblockPubkeyByMessage(messageId),
      isPubkeyBlocked: (pubkey) => base.isPubkeyBlocked(pubkey),
      isZapperPubkey: (pubkey) => base.isZapperPubkey(pubkey),
      listBlockedPubkeys: () => base.listBlockedPubkeys(),
      listBlockedPubkeyRows: (limit) => base.listBlockedPubkeyRows(limit),
      listUnattributedIndexedReceipts: (limit, before) =>
        base.listUnattributedIndexedReceipts(limit, before),
    };
    const res = await mount(await namedStore('Ada'), store).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'x',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(503);
  });

  it('skips push when create collapses to an existing id', async () => {
    const authStore = await namedStore('Ada');
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/other',
      accountId: 'other',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const existing = {
      id: 'existing-collapsed',
      accountId: 'acc',
      name: 'Ada',
      text: 'x',
      createdAt: new Date(now()),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    const base = new InMemoryMessageStore();
    const store: MessageStore = {
      ...base,
      listLatest: (limit) => base.listLatest(limit),
      listFeed: (query) => base.listFeed(query),
      listDebug: (limit) => base.listDebug(limit),
      postCountsByUtcDay: () => base.postCountsByUtcDay(),
      listHidden: (limit) => base.listHidden(limit),
      listIdsByPrefix: (prefix) => base.listIdsByPrefix(prefix),
      listPlaces: (limit) => base.listPlaces(limit),
      listShopPins: (limit) => base.listShopPins(limit),
      listLiveAssignedShops: () => base.listLiveAssignedShops(),
      listDirectChildren: (parentId) => base.listDirectChildren(parentId),
      listChildIds: (parentId) => base.listChildIds(parentId),
      listReplies: (parentId, limit, includeHidden) =>
        base.listReplies(parentId, limit, includeHidden),
      listRecentReplies: (limit) => base.listRecentReplies(limit),
      findLiveByAccountContent: async () => undefined,
      accountHasLivePost: (accountId, excludeId) => base.accountHasLivePost(accountId, excludeId),
      accountHasLiveTopLevelPost: (accountId, excludeId) =>
        base.accountHasLiveTopLevelPost(accountId, excludeId),
      accountHasTopLevelPost: (accountId, excludeId) =>
        base.accountHasTopLevelPost(accountId, excludeId),
      createFirstPost: (row, excludeId) => base.createFirstPost(row, excludeId),
      accountHasLiveTopLevelMediaPost: (accountId, excludeId) =>
        base.accountHasLiveTopLevelMediaPost(accountId, excludeId),
      latestLiveTopLevelMediaId: (accountId) => base.latestLiveTopLevelMediaId(accountId),
      accountHasWelcomeGift: (accountId, platformAccountId) =>
        base.accountHasWelcomeGift(accountId, platformAccountId),
      countByAccount: (accountId) => base.countByAccount(accountId),
      countByPubkey: (pubkey) => base.countByPubkey(pubkey),
      countAttributedReplies: (parentId) => base.countAttributedReplies(parentId),
      listPostsByAccount: (accountId, limit) => base.listPostsByAccount(accountId, limit),
      listPostsByPubkey: (pubkey, limit) => base.listPostsByPubkey(pubkey, limit),
      countShopsByAccount: (accountId) => base.countShopsByAccount(accountId),
      listShopsByAccount: (accountId, limit) => base.listShopsByAccount(accountId, limit),
      countShopsByPubkey: (pubkey) => base.countShopsByPubkey(pubkey),
      listShopsByPubkey: (pubkey, limit) => base.listShopsByPubkey(pubkey, limit),
      countCreditsByAccount: (accountId) => base.countCreditsByAccount(accountId),
      listCreditsByAccount: (accountId, limit) => base.listCreditsByAccount(accountId, limit),
      countCreditsByPubkey: (pubkey) => base.countCreditsByPubkey(pubkey),
      listCreditsByPubkey: (pubkey, limit) => base.listCreditsByPubkey(pubkey, limit),
      listRepliesByAccount: (accountId, limit) => base.listRepliesByAccount(accountId, limit),
      listRepliesByPubkey: (pubkey, limit) => base.listRepliesByPubkey(pubkey, limit),
      create: async () => ({ ...existing, createdAt: new Date(existing.createdAt.getTime()) }),
      getPhoto: (id) => base.getPhoto(id),
      getExtraPhoto: (id, index) => base.getExtraPhoto(id, index),
      listExtraPhotos: (id) => base.listExtraPhotos(id),
      getPhotoContentTypes: (id) => base.getPhotoContentTypes(id),
      getPhotoSet: (id) => base.getPhotoSet(id),
      deleteById: (id) => base.deleteById(id),
      markDeleted: (id, at, by) => base.markDeleted(id, at, by),
      markUndeleted: (id) => base.markUndeleted(id),
      setPlace: (...args) => base.setPlace(...args),
      setShopAccount: (...args) => base.setShopAccount(...args),
      appendEdit: (row) => base.appendEdit(row),
      listEdits: (messageId) => base.listEdits(messageId),
      getById: (id) => base.getById(id),
      getByIds: (ids) => base.getByIds(ids),
      getByEventId: (eventId) => base.getByEventId(eventId),
      listPublishedEventIds: (limit) => base.listPublishedEventIds(limit),
      claimUnsigned: (limit, nowMs, leaseMs) => base.claimUnsigned(limit, nowMs, leaseMs),
      claimUnpublished: (limit, nowMs, leaseMs) => base.claimUnpublished(limit, nowMs, leaseMs),
      listPendingSigned: (limit) => base.listPendingSigned(limit),
      clearSignedEvent: (id, expected) => base.clearSignedEvent(id, expected),
      listSignedMissingPhoto: (limit) => base.listSignedMissingPhoto(limit),
      listSignedMissingVideo: (limit) => base.listSignedMissingVideo(limit),
      listSignedMissingHashtags: (limit) => base.listSignedMissingHashtags(limit),
      resetSignedEvent: (id, expected) => base.resetSignedEvent(id, expected),
      updateText: (...args) => base.updateText(...args),
      updatePhoto: (id, photo) => base.updatePhoto(id, photo),
      updateSignedEvent: (id, eventId, nostrEvent) =>
        base.updateSignedEvent(id, eventId, nostrEvent),
      updatePublishState: (id, state, epoch) => base.updatePublishState(id, state, epoch),
      addSats: (id, extra, delta) => base.addSats(id, extra, delta),
      addReceivedSats: (id, extra, delta) => base.addReceivedSats(id, extra, delta),
      claimZapPayment: (hash, receiptId, at) => base.claimZapPayment(hash, receiptId, at),
      zapPaymentReceiptId: (hash) => base.zapPaymentReceiptId(hash),
      recordZapReceipt: (receiptId, messageId, sats, delta) =>
        base.recordZapReceipt(receiptId, messageId, sats, delta),
      recordInvoiceAttempt: (row) => base.recordInvoiceAttempt(row),
      heartStats: (ids, viewer) => base.heartStats(ids, viewer),
      heartSenders: (id) => base.heartSenders(id),
      listInvoiceAttempts: (limit) => base.listInvoiceAttempts(limit),
      listInvoiceAttemptsForMessage: (messageId) => base.listInvoiceAttemptsForMessage(messageId),
      listRecentOkInvoiceAttempts: (since, limit) => base.listRecentOkInvoiceAttempts(since, limit),
      recordZapIngest: (row) => base.recordZapIngest(row),
      listZapIngests: (limit) => base.listZapIngests(limit),
      findOkInvoiceByPaymentHash: (hash) => base.findOkInvoiceByPaymentHash(hash),
      findOkInvoiceByDescription: (messageId, description) =>
        base.findOkInvoiceByDescription(messageId, description),
      listCreditPayers: (messageId) => base.listCreditPayers(messageId),
      previewCreditPayerSnapshot: (messageId, currency, through) =>
        base.previewCreditPayerSnapshot(messageId, currency, through),
      sumUnassignedCreditSats: (messageId) => base.sumUnassignedCreditSats(messageId),
      listRepayments: (messageId) => base.listRepayments(messageId),
      listLoanLedger: (accountId) => base.listLoanLedger(accountId),
      markRepaymentPaid: (row) => base.markRepaymentPaid(row),
      listRepaymentParts: (messageId) => base.listRepaymentParts(messageId),
      withAccountLocks: (accountIds, run) => base.withAccountLocks(accountIds, () => run(store)),
      withMessageLock: (messageId, run) => base.withMessageLock(messageId, run),
      withRepaymentLock: (messageId, dayIndex, recipientAccountId, run) =>
        base.withRepaymentLock(messageId, dayIndex, recipientAccountId, run),
      markRepaymentPartPaid: (row) => base.markRepaymentPartPaid(row),
      isClaimOnlyRepaymentInvoice: (paymentHash, identity) =>
        base.isClaimOnlyRepaymentInvoice(paymentHash, identity),
      settleRepaymentPayment: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPayment(paymentHash, receiptEventId, claimedAt, settlement),
      settleRepaymentPaymentLocked: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPaymentLocked(paymentHash, receiptEventId, claimedAt, settlement),
      closeCredit: (messageId, at) => base.closeCredit(messageId, at),
      findOkInvoiceByPr: (pr) => base.findOkInvoiceByPr(pr),
      updateZapReceiptGift: (...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>) =>
        base.updateZapReceiptGift(...args),
      getZapReceiptGift: (id) => base.getZapReceiptGift(id),
      listZapReceiptsAwaitingGiftReply: (limit) => base.listZapReceiptsAwaitingGiftReply(limit),
      listInvoiceAttemptsForPayer: (payerAccountId) =>
        base.listInvoiceAttemptsForPayer(payerAccountId),
      listIndexedZapIngests: () => base.listIndexedZapIngests(),
      listAuthoredMessages: (accountId) => base.listAuthoredMessages(accountId),
      listFundedCredits: () => base.listFundedCredits(),
      listOpenConversationZapEventIds: () => base.listOpenConversationZapEventIds(),
      replacePhotos: (id, photos) => base.replacePhotos(id, photos),
      attributeZapReceipt: (receiptEventId, attribution) =>
        base.attributeZapReceipt(receiptEventId, attribution),
      recordZapper: (pubkey, receiptEventId, at) => base.recordZapper(pubkey, receiptEventId, at),
      listZapperPubkeys: () => base.listZapperPubkeys(),
      listZappers: (limit) => base.listZappers(limit),
      blockPubkeyAndHideRows: (pubkey, at, byAccountId, messageId) =>
        base.blockPubkeyAndHideRows(pubkey, at, byAccountId, messageId),
      unblockPubkeyByMessage: (messageId) => base.unblockPubkeyByMessage(messageId),
      isPubkeyBlocked: (pubkey) => base.isPubkeyBlocked(pubkey),
      isZapperPubkey: (pubkey) => base.isZapperPubkey(pubkey),
      listBlockedPubkeys: () => base.listBlockedPubkeys(),
      listBlockedPubkeyRows: (limit) => base.listBlockedPubkeyRows(limit),
      listUnattributedIndexedReceipts: (limit, before) =>
        base.listUnattributedIndexedReceipts(limit, before),
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store,
        authStore,
        now,
        pushStore,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'x',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }).id).toBe('existing-collapsed');
    expect(await pushStore.claimPending(20, now() + 1, 60_000)).toHaveLength(0);
  });

  it('rejects a bad photo payload', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        photo: {
          contentType: 'image/gif',
          data: Buffer.from([0x47, 0x49, 0x46, 0x38]).toString('base64'),
        },
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB',
    });
  });

  it('posts a singular photo with photoCount 1 and no extra still', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as { id: string; hasPhoto: boolean; photoCount: number };
    expect(created.hasPhoto).toBe(true);
    expect(created.photoCount).toBe(1);
    const extra = await app.request(`/messages/${created.id}/photo/1.jpg`);
    expect(extra.status).toBe(404);
    expect(await extra.json()).toEqual({ error: 'Photo not found' });
  });

  it('posts a photos gallery of two stills and serves index 0 and 1', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        photos: [
          { contentType: 'image/jpeg', data: JPEG_B64 },
          { contentType: 'image/jpeg', data: JPEG2_B64 },
        ],
      }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as { id: string; hasPhoto: boolean; photoCount: number };
    expect(created.photoCount).toBe(2);
    expect(created.hasPhoto).toBe(true);
    const photo0 = await app.request(`/messages/${created.id}/photo.jpg`);
    expect(photo0.status).toBe(200);
    expect(new Uint8Array(await photo0.arrayBuffer())).toEqual(JPEG_BYTES);
    const photo1 = await app.request(`/messages/${created.id}/photo/1.jpg`);
    expect(photo1.status).toBe(200);
    expect(new Uint8Array(await photo1.arrayBuffer())).toEqual(JPEG2_BYTES);
  });

  it('uses photos over singular photo when both are sent', async () => {
    const app = mount(await namedStore('Ada'));
    const post = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
        photos: [
          { contentType: 'image/jpeg', data: JPEG2_B64 },
          { contentType: 'image/jpeg', data: JPEG3_B64 },
        ],
      }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as { id: string; photoCount: number };
    expect(created.photoCount).toBe(2);
    const photo0 = await app.request(`/messages/${created.id}/photo`);
    expect(photo0.status).toBe(200);
    expect(new Uint8Array(await photo0.arrayBuffer())).toEqual(JPEG2_BYTES);
    const photo1 = await app.request(`/messages/${created.id}/photo/1.jpg`);
    expect(photo1.status).toBe(200);
    expect(new Uint8Array(await photo1.arrayBuffer())).toEqual(JPEG3_BYTES);
  });

  it('rejects more than 10 photos before decode', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        photos: Array.from({ length: 11 }, () => ({ contentType: 'image/jpeg', data: 'x' })),
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'At most 10 photos' });
  });

  it('rejects an invalid gallery item in photos', async () => {
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        photos: [
          {
            contentType: 'image/gif',
            data: Buffer.from([0x47, 0x49, 0x46, 0x38]).toString('base64'),
          },
        ],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB',
    });
  });

  it('returns 409 when a raced create reports a conflicting place', async () => {
    const res = await mount(
      await namedStore('Ada'),
      throwingStore({
        findLiveByAccountContent: async () => undefined,
        create: async () => {
          throw new Error('place conflicts with live media');
        },
      }),
    ).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'same caption',
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'A live note with this media already exists' });
  });

  it('returns 503 when create throws a non-error', async () => {
    const res = await mount(
      await namedStore('Ada'),
      throwingStore({
        create: async () => {
          throw 'boom';
        },
      }),
    ).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
  });

  it('returns 503 and logs when create throws', async () => {
    const res = await mount(
      await namedStore('Ada'),
      throwingStore({
        listLatest: async () => [],
        listFeed: async () => [],
      }),
    ).request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.create.failed')).toBe(true);
  });
});

describe('POST /messages/:id/invoice', () => {
  it('returns 409 when the payer has not agreed to rules', async () => {
    const res = await mount(await seededStore()).request(
      '/messages/11111111-1111-4111-8111-111111111111/invoice',
      {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'missing_requirements',
      missing: ['rules'],
    });
  });

  it('returns 400 not 409 lightning-address when the note is unsigned', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '11111111-1111-4111-8111-111111111111',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(authStore, messageStore).request(
      '/messages/11111111-1111-4111-8111-111111111111/invoice',
      {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This message cannot be paid yet' });
  });

  it('returns 429 on a burst of invoice requests', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '55555555-5555-4555-8555-555555555555',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const limiter = new InvoiceRateLimiter();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: limiter,
      }),
    );
    const hit = async (): Promise<number> =>
      (
        await app.request('/messages/55555555-5555-4555-8555-555555555555/invoice', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ sats: 21 }),
        })
      ).status;
    await withNip57True(async () => {
      expect(await hit()).toBe(200);
    });
    expect(await hit()).toBe(429);
  });

  it('does not let an account merge delete the payer during a paused invoice mint', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    const messageId = '57575757-5757-4757-8757-575757575757';
    await messageStore.create({
      id: messageId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    let releaseMint!: () => void;
    const mintGate = new Promise<void>((resolve) => {
      releaseMint = resolve;
    });
    let mintPaused!: () => void;
    const paused = new Promise<void>((resolve) => {
      mintPaused = resolve;
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (String(input).includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      mintPaused();
      await mintGate;
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const app = mount(authStore, messageStore, {
      nostrKek: kek,
      lnurlServer: LNURL_SERVER,
      fetchImpl,
    });

    await withNip57True(async () => {
      const mint = app.request(`/messages/${messageId}/invoice`, {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });
      await paused;
      let mergeEntered = false;
      const merge = messageStore.withAccountLocks(['acc'], async () => {
        mergeEntered = true;
        await authStore.deleteAccount('acc');
      });
      await Promise.resolve();
      expect(mergeEntered).toBe(false);

      releaseMint();
      expect((await mint).status).toBe(200);
      await merge;
      expect(mergeEntered).toBe(true);
    });
  });

  it('does not persist a minted invoice when the payer is gone at the final re-read', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    const messageId = '58585858-5858-4858-8858-585858585858';
    await messageStore.create({
      id: messageId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (String(input).includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      await authStore.deleteAccount('acc');
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const app = mount(authStore, messageStore, {
      nostrKek: kek,
      lnurlServer: LNURL_SERVER,
      fetchImpl,
    });

    await withNip57True(async () => {
      const response = await app.request(`/messages/${messageId}/invoice`, {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });

      expect(response.status).toBe(401);
      expect(await messageStore.listInvoiceAttemptsForMessage(messageId)).toEqual([]);
    });
  });

  it('rechecks a payer deleted by the merge that held the account lock first', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    let releaseMerge!: () => void;
    const mergeGate = new Promise<void>((resolve) => {
      releaseMerge = resolve;
    });
    let mergeEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      mergeEntered = resolve;
    });
    const held = messageStore.withAccountLocks(['acc'], async () => {
      mergeEntered();
      await mergeGate;
    });
    await entered;
    const withAccountLocks = messageStore.withAccountLocks.bind(messageStore);
    let invoiceLockRequested!: () => void;
    const requested = new Promise<void>((resolve) => {
      invoiceLockRequested = resolve;
    });
    vi.spyOn(messageStore, 'withAccountLocks').mockImplementation((accountIds, run) => {
      invoiceLockRequested();
      return withAccountLocks(accountIds, run);
    });
    const app = mount(authStore, messageStore);
    const request = app.request('/messages/59595959-5959-4959-8959-595959595959/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    await requested;
    await authStore.deleteAccount('acc');
    releaseMerge();
    await held;

    expect((await request).status).toBe(401);
  });

  it('locks an uppercase direct gift id until mint storage finishes before close', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    const messageId = 'a6565656-5656-4656-8656-565656565656';
    await messageStore.create({
      id: messageId,
      accountId: 'acc',
      name: 'Ada',
      text: 'collecting credit',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
      goalSats: 1_000,
      goalRepayable: true,
      goalTermDays: 2,
      goalFundedAt: null,
    });
    let entered = (): void => undefined;
    const mintStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = (): void => undefined;
    const mintGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (String(input).includes('/.well-known/lnurlp/')) {
        return Response.json({
          callback: 'https://example.test/lnurlp/callback',
          minSendable: 1000,
          maxSendable: 10_000_000_000,
          allowsNostr: true,
          nostrPubkey: 'aa'.repeat(32),
        });
      }
      entered();
      await mintGate;
      return Response.json({ pr: 'lnbc21n1test' });
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    await withNip57True(async () => {
      const issue = app.request(`/messages/${messageId.toUpperCase()}/invoice`, {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });
      await mintStarted;
      let closeFinished = false;
      const close = messageStore.closeCredit(messageId, new Date(now())).then((result) => {
        closeFinished = true;
        return result;
      });
      await Promise.resolve();
      expect(closeFinished).toBe(false);
      release();
      expect((await issue).status).toBe(200);
      expect(await messageStore.listInvoiceAttemptsForMessage(messageId)).toHaveLength(1);
      expect((await close)?.closedAt).toEqual(new Date(now()));
    });
  });

  it('does not consume the invoice limiter on a missing id', async () => {
    const limiter = new InvoiceRateLimiter();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore: await namedStore('Ada'),
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: limiter,
      }),
    );
    const hit = async (): Promise<number> =>
      (
        await app.request('/messages/00000000-0000-4000-8000-000000000001/invoice', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ sats: 21 }),
        })
      ).status;
    expect(await hit()).toBe(404);
    expect(await hit()).toBe(404);
  });

  it('does not consume the invoice limiter on an unpayable note', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '66666666-6666-4666-8666-666666666666',
      accountId: 'acc',
      name: 'Ada',
      text: 'unsigned',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '77777777-7777-4777-8777-777777777777',
      accountId: 'acc',
      name: 'Ada',
      text: 'payable',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const limiter = new InvoiceRateLimiter();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: limiter,
      }),
    );
    const hit = async (id: string): Promise<number> =>
      (
        await app.request(`/messages/${id}/invoice`, {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ sats: 21 }),
        })
      ).status;
    expect(await hit('66666666-6666-4666-8666-666666666666')).toBe(400);
    expect(await hit('66666666-6666-4666-8666-666666666666')).toBe(400);
    await withNip57True(async () => {
      expect(await hit('77777777-7777-4777-8777-777777777777')).toBe(200);
    });
  });

  it('returns 400 for a non-integer sats body', async () => {
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore: await namedStore('Ada'),
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/11111111-1111-4111-8111-111111111111/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 1.5 }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 and persists bad_body when sats exceed 10 million', async () => {
    const messageStore = new InMemoryMessageStore();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore: await namedStore('Ada'),
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/11111111-1111-4111-8111-111111111111/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 10_000_001 }),
    });
    expect(res.status).toBe(400);
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('bad_body');
    expect(attempts[0]?.httpStatus).toBe(400);
    expect(attempts[0]?.pr).toBeNull();
  });

  it('returns 400 when invoice text is too long', async () => {
    const messageStore = new InMemoryMessageStore();
    const app = mount(await namedStore('Ada'), messageStore);
    const res = await app.request('/messages/11111111-1111-4111-8111-111111111111/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21, text: 'A'.repeat(MESSAGE_MAX_LENGTH + 1) }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts[0]?.result).toBe('bad_body');
  });

  it('stores the fiat shown unpinned when the text is rejected before the spot check', async () => {
    const messageStore = new InMemoryMessageStore();
    const latest = vi.fn(async () => {
      throw new Error('the spot is not read before the text check');
    });
    const app = mount(await namedStore('Ada'), messageStore, { fxSpot: { latest } });
    const res = await app.request('/messages/11111111-1111-4111-8111-111111111111/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        sats: 21,
        text: 'A'.repeat(MESSAGE_MAX_LENGTH + 1),
        amountUsd: '5.00',
        amountChf: '4.00',
        amountEur: '4.50',
        amountPhp: '280.00',
      }),
    });
    expect(res.status).toBe(400);
    expect(latest).not.toHaveBeenCalled();
    const attempt = (await messageStore.listInvoiceAttempts(1))[0];
    expect(attempt?.result).toBe('bad_body');
    expect(attempt?.fiatPinned).toBe(false);
    expect(attempt?.amountUsd).toBe('5.00');
    expect(attempt?.amountChf).toBe('4.00');
    expect(attempt?.amountEur).toBe('4.50');
    expect(attempt?.amountPhp).toBe('280.00');
  });

  it('rejects a shown amount that is not a fiat string', async () => {
    const messageStore = new InMemoryMessageStore();
    const app = mount(await namedStore('Ada'), messageStore);
    const res = await app.request('/messages/11111111-1111-4111-8111-111111111111/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21, amountUsd: 'nope' }),
    });
    expect(res.status).toBe(400);
    const attempt = (await messageStore.listInvoiceAttempts(1))[0];
    expect(attempt?.result).toBe('bad_body');
    expect(attempt?.fiatPinned).toBe(false);
    expect(attempt?.amountUsd).toBeNull();
  });

  describe('shown amounts against the stored spot', () => {
    // 1 BTC = 50 000 USD = 45 000 CHF = 46 000 EUR = 2 800 000 PHP.
    // Stamped one minute before the route clock, so it is fresh.
    const quote: FxSpotQuote = {
      asOf: new Date(now() - 60_000).toISOString(),
      source: 'test',
      rates: { USD: '50000.00', CHF: '45000.00', EUR: '46000.00', PHP: '2800000.00' },
    };
    const missingId = '11111111-1111-4111-8111-111111111111';

    async function invoice(
      body: Record<string, unknown>,
      fxSpot: MessagesRouteDeps['fxSpot'],
    ): Promise<{ res: Response; attempt: MessageInvoiceAttempt | undefined }> {
      const messageStore = new InMemoryMessageStore();
      const app = mount(
        await namedStore('Ada'),
        messageStore,
        fxSpot === undefined ? {} : { fxSpot },
      );
      const res = await app.request(`/messages/${missingId}/invoice`, {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { res, attempt: (await messageStore.listInvoiceAttempts(1))[0] };
    }

    it('rejects 1 sat whose shown PHP is far above its spot value, so no invoice can fund a credit', async () => {
      const latest = vi.fn(async () => quote);
      const { res, attempt } = await invoice({ sats: 1, amountPhp: '999999.00' }, { latest });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Shown amount is above the current price' });
      expect(latest).toHaveBeenCalledTimes(1);
      expect(attempt).toMatchObject({
        result: 'bad_body',
        httpStatus: 400,
        amountSats: 1,
        pr: null,
        paymentHash: null,
        fiatPinned: false,
        amountPhp: '999999.00',
      });
    });

    it('pins amounts up to the exact spot value plus 10 percent', async () => {
      // 1000 sats = 0.50 USD, 0.45 CHF, 0.46 EUR, 28.00 PHP; plus 10 %:
      // 0.55 USD, 0.495 CHF, 0.506 EUR, 30.80 PHP.
      const { res, attempt } = await invoice(
        {
          sats: 1000,
          amountUsd: '0.55',
          amountChf: '0.49',
          amountEur: '0.50',
          amountPhp: '30.80',
        },
        { latest: async () => quote },
      );
      expect(res.status).toBe(404);
      expect(attempt).toMatchObject({
        result: 'not_found',
        fiatPinned: true,
        amountUsd: '0.55',
        amountChf: '0.49',
        amountEur: '0.50',
        amountPhp: '30.80',
      });
    });

    it('rejects one cent above the tolerance', async () => {
      const { res, attempt } = await invoice(
        { sats: 1000, amountUsd: '0.56' },
        { latest: async () => quote },
      );
      expect(res.status).toBe(400);
      expect(attempt?.result).toBe('bad_body');
    });

    it('rejects one cent on 1 sat, whose value is far below a cent', async () => {
      // 1 sat = 0.0005 USD; plus 10 % is 0.00055 USD, not rounded up to 0.01.
      const { res, attempt } = await invoice(
        { sats: 1, amountUsd: '0.01', amountChf: '0.00', amountEur: null },
        { latest: async () => quote },
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Shown amount is above the current price' });
      expect(attempt).toMatchObject({ result: 'bad_body', fiatPinned: false, amountUsd: '0.01' });
    });

    it('lets 1 sat show 0.00 and pins it', async () => {
      const { attempt } = await invoice(
        { sats: 1, amountUsd: '0.00', amountChf: null },
        { latest: async () => quote },
      );
      expect(attempt).toMatchObject({ result: 'not_found', fiatPinned: true, amountUsd: '0.00' });
    });

    it('lets one cent through at the smallest sats worth it', async () => {
      // 1 cent = 20 sats; 19 sats * 1.10 = 1.045 cents, 18 sats * 1.10 = 0.99 cents.
      const within = await invoice({ sats: 19, amountUsd: '0.01' }, { latest: async () => quote });
      expect(within.attempt).toMatchObject({ result: 'not_found', fiatPinned: true });
      const above = await invoice({ sats: 18, amountUsd: '0.01' }, { latest: async () => quote });
      expect(above.res.status).toBe(400);
    });

    async function expectUnavailable(
      body: Record<string, unknown>,
      fxSpot: MessagesRouteDeps['fxSpot'],
      sent: Partial<MessageInvoiceAttempt>,
    ): Promise<void> {
      const { res, attempt } = await invoice(body, fxSpot);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
      expect(attempt).toMatchObject({
        result: 'spot_unavailable',
        httpStatus: 503,
        pr: null,
        paymentHash: null,
        fiatPinned: false,
        ...sent,
      });
    }

    it('mints nothing when no spot quote is stored', async () => {
      await expectUnavailable(
        { sats: 1, amountPhp: '999999.00' },
        { latest: async () => null },
        { amountPhp: '999999.00' },
      );
    });

    it('mints nothing without a spot reader', async () => {
      await expectUnavailable({ sats: 21, amountUsd: '5.00' }, undefined, { amountUsd: '5.00' });
    });

    it('mints nothing when the spot read throws', async () => {
      await expectUnavailable(
        { sats: 1000, amountUsd: '0.50' },
        { latest: () => Promise.reject(new Error('spot down')) },
        { amountUsd: '0.50' },
      );
    });

    it('mints nothing when the quote lacks a shown currency', async () => {
      await expectUnavailable(
        { sats: 1000, amountUsd: '0.50', amountPhp: '28.00' },
        { latest: async () => ({ ...quote, rates: { USD: '50000.00' } }) },
        { amountUsd: '0.50', amountPhp: '28.00' },
      );
    });

    it('mints nothing when the quote is 10 minutes old or older', async () => {
      const stale = { ...quote, asOf: new Date(now() - 10 * 60_000).toISOString() };
      await expectUnavailable(
        { sats: 1000, amountUsd: '0.50' },
        { latest: async () => stale },
        { amountUsd: '0.50' },
      );
      const almost = { ...quote, asOf: new Date(now() - 10 * 60_000 + 1).toISOString() };
      const { attempt } = await invoice(
        { sats: 1000, amountUsd: '0.50' },
        { latest: async () => almost },
      );
      expect(attempt).toMatchObject({ result: 'not_found', fiatPinned: true, amountUsd: '0.50' });
    });

    it('mints nothing when the quote time cannot be read', async () => {
      await expectUnavailable(
        { sats: 1000, amountUsd: '0.50' },
        { latest: async () => ({ ...quote, asOf: 'nope' }) },
        { amountUsd: '0.50' },
      );
    });

    it('needs no spot for amounts that claim nothing', async () => {
      const latest = vi.fn(async () => null);
      const { attempt } = await invoice(
        { sats: 21, amountUsd: '0.00', amountPhp: null },
        { latest },
      );
      expect(attempt).toMatchObject({ result: 'not_found', fiatPinned: true, amountUsd: '0.00' });
    });

    it('does not read the spot when no amount key is sent', async () => {
      const latest = vi.fn(async () => null);
      const { attempt } = await invoice({ sats: 21 }, { latest });
      expect(latest).not.toHaveBeenCalled();
      expect(attempt).toMatchObject({ result: 'not_found', fiatPinned: false, amountUsd: null });
    });

    it('refuses a pinned gift without the currency of a collecting fiat credit', async () => {
      const messageStore = new InMemoryMessageStore();
      const app = mount(await namedStore('Ada'), messageStore, {
        fxSpot: { latest: async () => quote },
      });
      const ids = {
        external: '31313131-3131-4313-8313-313131313131',
        member: '32323232-3232-4323-8323-323232323232',
        funded: '33333333-3333-4333-8333-333333333333',
        bitcoin: '34343434-3434-4343-8343-343434343434',
        plain: '35353535-3535-4353-8353-353535353535',
      };
      const ask = async (id: string, over: Partial<MessageRow>): Promise<void> => {
        await messageStore.create({
          id,
          accountId: null,
          name: 'External',
          text: 'fiat credit',
          createdAt: new Date(now()),
          hasPhoto: false,
          ...unsignedNostrDefaults(),
          goalSats: 2000,
          goalCurrency: 'USD',
          goalAmount: '2.00',
          goalRepayable: true,
          goalTermDays: 1,
          goalFundedAt: null,
          ...over,
        });
      };
      await ask(ids.external, {});
      await ask(ids.member, { accountId: 'bob', name: 'Bob' });
      await ask(ids.funded, { goalFundedAt: new Date(now()) });
      await ask(ids.bitcoin, { goalCurrency: 'BTC', goalAmount: '2000' });
      await ask(ids.plain, { goalRepayable: null, goalTermDays: null });
      const pay = async (
        id: string,
        body: Record<string, unknown>,
      ): Promise<{ res: Response; attempt: MessageInvoiceAttempt | undefined }> => {
        // Every attempt here has the same clock time, so find the new one by id.
        const before = new Set((await messageStore.listInvoiceAttempts(100)).map((row) => row.id));
        const res = await app.request(`/messages/${id}/invoice`, {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const after = await messageStore.listInvoiceAttempts(100);
        return { res, attempt: after.find((row) => !before.has(row.id)) };
      };

      // 1000 sats = 0.50 USD = 0.45 CHF at the quote. CHF alone claims nothing
      // toward a USD goal, so the gift is refused before any author check.
      const external = await pay(ids.external, { sats: 1000, amountChf: '0.45' });
      expect(external.res.status).toBe(400);
      expect(await external.res.json()).toEqual({
        error: 'A gift to this credit needs an amount in its currency',
      });
      expect(external.attempt).toMatchObject({
        result: 'bad_body',
        httpStatus: 400,
        authorAccountId: 'acc',
        pr: null,
        fiatPinned: false,
        amountUsd: null,
        amountChf: '0.45',
      });
      const member = await pay(ids.member, { sats: 1000, amountChf: '0.45' });
      expect(member.res.status).toBe(400);
      expect(member.attempt).toMatchObject({ result: 'bad_body', authorAccountId: 'bob' });

      // With the USD amount, without amount keys (the server pins the spot
      // value), once funded, on a bitcoin credit, or on a plain ask, the gift
      // goes on to the author checks.
      for (const [id, body] of [
        [ids.external, { sats: 1000, amountUsd: '0.50' }],
        [ids.external, { sats: 1000, amountUsd: '0.00' }],
        [ids.external, { sats: 1000 }],
        [ids.funded, { sats: 1000, amountChf: '0.45' }],
        [ids.bitcoin, { sats: 1000, amountChf: '0.45' }],
        [ids.plain, { sats: 1000, amountChf: '0.45' }],
      ] as const) {
        const passed = await pay(id, body);
        expect(passed.attempt?.result).toBe('no_author');
      }
    });

    it('pins the spot value of an unpinned gift to a collecting fiat credit, or mints nothing', async () => {
      const ids = {
        usd: '36363636-3636-4363-8363-363636363636',
        chf: '37373737-3737-4373-8373-373737373737',
        funded: '38383838-3838-4383-8383-383838383838',
        bitcoin: '39393939-3939-4393-8393-393939393939',
        plain: '3a3a3a3a-3a3a-43a3-83a3-3a3a3a3a3a3a',
      };
      type Pay = (
        id: string,
        body: Record<string, unknown>,
      ) => Promise<{ res: Response; attempt: MessageInvoiceAttempt | undefined }>;
      const setup = async (fxSpot: MessagesRouteDeps['fxSpot']): Promise<Pay> => {
        const messageStore = new InMemoryMessageStore();
        const app = mount(
          await namedStore('Ada'),
          messageStore,
          fxSpot === undefined ? {} : { fxSpot },
        );
        const ask = async (id: string, over: Partial<MessageRow>): Promise<void> => {
          await messageStore.create({
            id,
            accountId: null,
            name: 'External',
            text: 'fiat credit',
            createdAt: new Date(now()),
            hasPhoto: false,
            ...unsignedNostrDefaults(),
            goalSats: 2000,
            goalCurrency: 'USD',
            goalAmount: '2.00',
            goalRepayable: true,
            goalTermDays: 1,
            goalFundedAt: null,
            ...over,
          });
        };
        await ask(ids.usd, {});
        await ask(ids.chf, { goalCurrency: 'CHF' });
        await ask(ids.funded, { goalFundedAt: new Date(now()) });
        await ask(ids.bitcoin, { goalCurrency: 'BTC', goalAmount: '2000' });
        await ask(ids.plain, { goalRepayable: null, goalTermDays: null });
        return async (id, body) => {
          const before = new Set((await messageStore.listInvoiceAttempts(100)).map((r) => r.id));
          const res = await app.request(`/messages/${id}/invoice`, {
            method: 'POST',
            headers: { ...AUTH, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          const after = await messageStore.listInvoiceAttempts(100);
          return { res, attempt: after.find((row) => !before.has(row.id)) };
        };
      };

      // 1000 sats at the fresh quote: 0.50 USD, 0.45 CHF, 0.46 EUR, 28.00 PHP.
      // The server pins them, so the gift goes on to the author checks with an
      // amount in the credit currency.
      const fresh = await setup({ latest: async () => quote });
      for (const id of [ids.usd, ids.chf]) {
        const pinned = await fresh(id, { sats: 1000 });
        expect(pinned.attempt).toMatchObject({
          result: 'no_author',
          fiatPinned: true,
          amountUsd: '0.50',
          amountChf: '0.45',
          amountEur: '0.46',
          amountPhp: '28.00',
        });
      }
      // Rounded down, never in the payer's favour: 19 sats is 0.0095 USD.
      const dust = await fresh(ids.usd, { sats: 19 });
      expect(dust.attempt).toMatchObject({ fiatPinned: true, amountUsd: '0.00' });

      const expectRefused = async (pay: Pay, id: string): Promise<void> => {
        const { res, attempt } = await pay(id, { sats: 1000 });
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
        expect(attempt).toMatchObject({
          result: 'spot_unavailable',
          httpStatus: 503,
          authorAccountId: 'acc',
          pr: null,
          paymentHash: null,
          fiatPinned: false,
          amountUsd: null,
          amountChf: null,
          amountEur: null,
          amountPhp: null,
        });
      };
      // No reader, no quote, a failed read, a stale or unreadable quote, or a
      // quote without the credit currency (an unusable rate counts as none).
      await expectRefused(await setup(undefined), ids.usd);
      await expectRefused(await setup({ latest: async () => null }), ids.usd);
      await expectRefused(
        await setup({ latest: () => Promise.reject(new Error('spot down')) }),
        ids.usd,
      );
      await expectRefused(
        await setup({
          latest: async () => ({ ...quote, asOf: new Date(now() - 10 * 60_000).toISOString() }),
        }),
        ids.usd,
      );
      await expectRefused(
        await setup({ latest: async () => ({ ...quote, asOf: 'nope' }) }),
        ids.usd,
      );
      const usdOnly = await setup({
        latest: async () => ({ ...quote, rates: { USD: '50000.00', CHF: '0' } }),
      });
      await expectRefused(usdOnly, ids.chf);
      expect((await usdOnly(ids.usd, { sats: 1000 })).attempt).toMatchObject({
        result: 'no_author',
        fiatPinned: true,
        amountUsd: '0.50',
        amountChf: null,
      });

      // Once funded, on a bitcoin credit, or on a plain ask, an unpinned gift
      // reads no spot and stays unpinned.
      const latest = vi.fn(async () => null);
      const other = await setup({ latest });
      for (const id of [ids.funded, ids.bitcoin, ids.plain]) {
        const passed = await other(id, { sats: 1000 });
        expect(passed.attempt).toMatchObject({
          result: 'no_author',
          fiatPinned: false,
          amountUsd: null,
        });
      }
      expect(latest).not.toHaveBeenCalled();
    });

    it('stores the server-pinned amount on the minted gift to a collecting fiat credit', async () => {
      const { parseNostrKek } = await import('@/lib/nostr/kek');
      const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
      const kek = parseNostrKek('11'.repeat(32));
      const authStore = await namedStore('Ada');
      await ensureAccountNostrKey(authStore, 'acc', kek);
      const messageStore = new InMemoryMessageStore();
      const messageId = '3b3b3b3b-3b3b-43b3-83b3-3b3b3b3b3b3b';
      await messageStore.create({
        id: messageId,
        accountId: 'acc',
        name: 'Ada',
        text: 'collecting fiat credit',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        eventId: 'ee'.repeat(32),
        goalSats: 2000,
        goalCurrency: 'PHP',
        goalAmount: '56.00',
        goalRepayable: true,
        goalTermDays: 1,
        goalFundedAt: null,
      });
      const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
        if (String(input).includes('/.well-known/lnurlp/')) {
          return Response.json({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          });
        }
        return Response.json({ pr: 'lnbc21n1test' });
      };
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          fxSpot: { latest: async () => quote },
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
        }),
      );
      await withNip57True(async () => {
        const res = await app.request(`/messages/${messageId}/invoice`, {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ sats: 1000 }),
        });
        expect(res.status).toBe(200);
      });
      // The ok row settles with these amounts (`pinnedInvoiceFiat`), not with
      // sats priced again at settlement. The server checked them, so a
      // collecting credit counts them (`fiat_spot_checked`).
      expect(await messageStore.listInvoiceAttemptsForMessage(messageId)).toEqual([
        expect.objectContaining({
          result: 'ok',
          fiatPinned: true,
          fiatSpotChecked: true,
          amountUsd: '0.50',
          amountChf: '0.45',
          amountEur: '0.46',
          amountPhp: '28.00',
        }),
      ]);
    });
  });

  it('returns 401 without a session', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages/m1/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 503 without a KEK', async () => {
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await authStore.setNostrKeyIfAbsent('acc', {
      pubkey: 'aa'.repeat(32),
      ciphertext: new Uint8Array(16),
      kekId: 1,
      custody: 'custodial',
    });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '88888888-8888-4888-8888-888888888888',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages/88888888-8888-4888-8888-888888888888/invoice',
      {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      },
    );
    expect(res.status).toBe(503);
  });

  it('issues a zap invoice when the note is payable', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '11111111-1111-4111-8111-111111111111',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const prevPublishPublic = process.env['NOSTR_PUBLISH_PUBLIC'];
    delete process.env['NOSTR_PUBLISH_PUBLIC'];
    let callbackUrl: string | undefined;
    try {
      const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
        const url = String(input);
        if (url.includes('/.well-known/lnurlp/')) {
          return new Response(
            JSON.stringify({
              callback: 'https://example.test/lnurlp/callback',
              minSendable: 1000,
              maxSendable: 10_000_000_000,
              allowsNostr: true,
              nostrPubkey: 'aa'.repeat(32),
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        callbackUrl = url;
        return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
          headers: { 'content-type': 'application/json' },
        });
      };
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
        }),
      );
      const bolt11 = await import('@/lib/bolt11');
      const nip57Spy = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
      try {
        const res = await app.request('/messages/11111111-1111-4111-8111-111111111111/invoice', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ sats: 21 }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          pr: 'lnbc21n1test',
          amountSats: 21,
          sparkInvoice: null,
        });
        expect(callbackUrl).toBeDefined();
        const nostrParam = new URL(callbackUrl ?? '').searchParams.get('nostr');
        expect(nostrParam).toBeTruthy();
        expect(nip57Spy.mock.calls[0]?.[1]).toBe(nostrParam);
        expect(Object.keys(JSON.parse(nostrParam ?? ''))).toEqual([
          'id',
          'pubkey',
          'created_at',
          'kind',
          'tags',
          'content',
          'sig',
        ]);
        const zapRequest = JSON.parse(nostrParam ?? '') as { tags: string[][] };
        const relaysTag = zapRequest.tags.find((tag) => tag[0] === 'relays');
        expect(relaysTag).toBeDefined();
        expect(relaysTag?.slice(1)).toContain('wss://relay.damus.io');
        expect(relaysTag?.slice(1)).not.toContain('wss://nostr.wine');
        expect(relaysTag?.slice(1)).not.toContain('wss://nostr.bitcoiner.social');
      } finally {
        nip57Spy.mockRestore();
      }
    } finally {
      if (prevPublishPublic === undefined) {
        delete process.env['NOSTR_PUBLISH_PUBLIC'];
      } else {
        process.env['NOSTR_PUBLISH_PUBLIC'] = prevPublishPublic;
      }
    }
  });

  it('issues a zap invoice when a signed reply is payable', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    const parentId = '11111111-1111-4111-8111-111111111111';
    const replyId = '12121212-1212-4121-8121-121212121212';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'aa'.repeat(32),
    });
    await messageStore.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: 'ee'.repeat(32),
    });
    const prevPublishPublic = process.env['NOSTR_PUBLISH_PUBLIC'];
    delete process.env['NOSTR_PUBLISH_PUBLIC'];
    let callbackUrl: string | undefined;
    try {
      const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
        const url = String(input);
        if (url.includes('/.well-known/lnurlp/')) {
          return new Response(
            JSON.stringify({
              callback: 'https://example.test/lnurlp/callback',
              minSendable: 1000,
              maxSendable: 10_000_000_000,
              allowsNostr: true,
              nostrPubkey: 'aa'.repeat(32),
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        callbackUrl = url;
        return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
          headers: { 'content-type': 'application/json' },
        });
      };
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
        }),
      );
      await withNip57True(async () => {
        const res = await app.request(`/messages/${replyId}/invoice`, {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ sats: 21 }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          pr: 'lnbc21n1test',
          amountSats: 21,
          sparkInvoice: null,
        });
        expect(callbackUrl).toBeDefined();
        const nostrParam = new URL(callbackUrl ?? '').searchParams.get('nostr');
        expect(nostrParam).toBeTruthy();
        const zapRequest = JSON.parse(nostrParam ?? '') as { tags: string[][] };
        const relaysTag = zapRequest.tags.find((tag) => tag[0] === 'relays');
        expect(relaysTag).toBeDefined();
        expect(relaysTag?.slice(1)).toContain('wss://relay.damus.io');
        expect(relaysTag?.slice(1)).not.toContain('wss://nostr.wine');
        expect(relaysTag?.slice(1)).not.toContain('wss://nostr.bitcoiner.social');
      });
    } finally {
      if (prevPublishPublic === undefined) {
        delete process.env['NOSTR_PUBLISH_PUBLIC'];
      } else {
        process.env['NOSTR_PUBLISH_PUBLIC'] = prevPublishPublic;
      }
    }
  });

  it('ensures a Nostr key for a payer who has none yet', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    await authStore.createAccount({
      id: 'payer',
      linkingKey: `02${'b'.repeat(64)}`,
      role: 'basis',
      name: 'Bob',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    await authStore.createSession({ token: 'payer-tok', accountId: 'payer', createdAt: now() });
    expect(await authStore.getNostrPublicKey('payer')).toBeUndefined();
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '44444444-4444-4444-8444-444444444444',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    await withNip57True(async () => {
      const res = await app.request('/messages/44444444-4444-4444-8444-444444444444/invoice', {
        method: 'POST',
        headers: {
          authorization: 'Bearer payer-tok',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sats: 21 }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ pr: 'lnbc21n1test', amountSats: 21, sparkInvoice: null });
      expect(await authStore.getNostrPublicKey('payer')).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it('returns 400 when the note is unsigned', async () => {
    const kek = new Uint8Array(32).fill(2);
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '22222222-2222-4222-8222-222222222222',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/22222222-2222-4222-8222-222222222222/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 no_author when the live author has no verified wallet', async () => {
    const authStore = await rulesStore({ name: 'Ada' });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '33333333-3333-4333-8333-333333333333',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/33333333-3333-4333-8333-333333333333/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This message cannot be paid yet',
      code: 'cannot_receive',
    });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('no_author');
    expect(attempts[0]?.httpStatus).toBe(400);
    expect(attempts[0]?.pr).toBeNull();
  });

  it('returns 400 no_author when a signed reply author has no verified wallet', async () => {
    const authStore = await rulesStore({ name: 'Ada' });
    const messageStore = new InMemoryMessageStore();
    const parentId = '11111111-1111-4111-8111-111111111111';
    const replyId = '12121212-1212-4121-8121-121212121212';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'aa'.repeat(32),
    });
    await messageStore.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = vi.fn(async (_input: string | URL | Request): Promise<Response> => {
      throw new Error('lnurl must not run');
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request(`/messages/${replyId}/invoice`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This message cannot be paid yet',
      code: 'cannot_receive',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('no_author');
    expect(attempts[0]?.httpStatus).toBe(400);
    expect(attempts[0]?.pr).toBeNull();
  });

  it('returns 404 for an unknown message', async () => {
    const authStore = await namedStore('Ada');
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore,
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/00000000-0000-4000-8000-000000000001/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(404);
  });

  it('returns 400 no_author when invoicing a Damus-only reply', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '14141414-1414-4141-8141-141414141414',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '13131313-1313-4131-8131-131313131313',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'from damus',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId: '14141414-1414-4141-8141-141414141414',
      authorPubkey: 'ab'.repeat(32),
      eventId: 'ee'.repeat(32),
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore: await namedStore('Ada'),
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/13131313-1313-4131-8131-131313131313/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "The author's wallet cannot receive this Bitcoin payment",
      code: 'cannot_receive',
    });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('no_author');
    expect(attempts[0]?.httpStatus).toBe(400);
    expect(attempts[0]?.pr).toBeNull();
  });

  it('returns 400 no_author when invoicing a top-level Damus-only note', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '16161616-1616-4161-8161-161616161616',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'from damus',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'ab'.repeat(32),
      eventId: 'ee'.repeat(32),
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore: await namedStore('Ada'),
        now,
        nostrKek: new Uint8Array(32).fill(1),
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/16161616-1616-4161-8161-161616161616/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "The author's wallet cannot receive this Bitcoin payment",
      code: 'cannot_receive',
    });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('no_author');
    expect(attempts[0]?.httpStatus).toBe(400);
    expect(attempts[0]?.authorAccountId).toBe('acc');
    expect(attempts[0]?.pr).toBeNull();
  });

  it('persists an ok invoice attempt with pr and isNip57Invoice from inspect', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const bolt11 = await import('@/lib/bolt11');
    const inspectSpy = vi.spyOn(bolt11, 'inspectBolt11').mockReturnValue({
      paymentHash: 'aa'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: 'bb'.repeat(32),
      expirySeconds: 86400,
    });
    const nip57Spy = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
        }),
      );
      const res = await app.request('/messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/invoice', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });
      expect(res.status).toBe(200);
      const attempts = await messageStore.listInvoiceAttempts(10);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.result).toBe('ok');
      expect(attempts[0]?.isNip57Invoice).toBe(true);
      expect(attempts[0]?.httpStatus).toBe(200);
      expect(attempts[0]?.pr).toBe('lnbc21n1test');
      expect(attempts[0]?.paymentHash).toBe('aa'.repeat(32));
      expect(attempts[0]?.descriptionHash).toBe('bb'.repeat(32));
      expect(attempts[0]?.zapRequest).not.toBeNull();
    } finally {
      inspectSpy.mockRestore();
      nip57Spy.mockRestore();
    }
  });

  it('stores heart true on a heart invoice to another author', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    await authStore.createAccount({
      id: 'author',
      linkingKey: null,
      role: 'verified',
      name: 'Bob',
      username: 'bob',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: now(),
      rulesAgreedAt: now(),
      walletRequired: true,
    });
    await verifyWallet(authStore, 'author');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    await ensureAccountNostrKey(authStore, 'author', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      accountId: 'author',
      name: 'Bob',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc1n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const bolt11 = await import('@/lib/bolt11');
    const inspectSpy = vi.spyOn(bolt11, 'inspectBolt11').mockReturnValue({
      paymentHash: 'aa'.repeat(32),
      amountMsat: 1000,
      description: null,
      descriptionHash: 'bb'.repeat(32),
      expirySeconds: 86400,
    });
    const nip57Spy = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
          sparkInvoices: new InMemorySparkInvoiceStore(),
        }),
      );
      const res = await app.request('/messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/invoice', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 1, heart: true }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { pr: string; amountSats: number; sparkInvoice: string };
      expect(body.amountSats).toBe(1);
      expect(body.sparkInvoice.startsWith('spark1')).toBe(true);
      const attempts = await messageStore.listInvoiceAttempts(10);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.result).toBe('ok');
      expect(attempts[0]?.heart).toBe(true);
      expect(attempts[0]?.amountSats).toBe(1);
    } finally {
      inspectSpy.mockRestore();
      nip57Spy.mockRestore();
    }
  });

  it('stores heart false when the field is omitted', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const bolt11 = await import('@/lib/bolt11');
    const inspectSpy = vi.spyOn(bolt11, 'inspectBolt11').mockReturnValue({
      paymentHash: 'aa'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: 'bb'.repeat(32),
      expirySeconds: 86400,
    });
    const nip57Spy = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
        }),
      );
      const res = await app.request('/messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/invoice', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });
      expect(res.status).toBe(200);
      const attempts = await messageStore.listInvoiceAttempts(10);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.result).toBe('ok');
      expect(attempts[0]?.heart).toBe(false);
    } finally {
      inspectSpy.mockRestore();
      nip57Spy.mockRestore();
    }
  });

  it('rejects a paid reply on the own note with 400 and records a self_reply attempt', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ef'.repeat(32),
    });
    const fetchImpl = async (): Promise<Response> => {
      throw new Error('LNURL must not run for a paid self-reply');
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21, text: 'my own reply' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'A reply on your own note is free; post it without a payment',
    });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('self_reply');
    expect(attempts[0]?.httpStatus).toBe(400);
    expect(attempts[0]?.heart).toBe(false);
    expect(attempts[0]?.authorAccountId).toBe('acc');
    expect(attempts[0]?.pr).toBeNull();
  });

  it('rejects a self-heart with 400 and records a self_heart attempt without LNURL', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (): Promise<Response> => {
      throw new Error('LNURL must not run for a self-heart');
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 1, heart: true }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'You cannot send a heart to yourself' });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('self_heart');
    expect(attempts[0]?.httpStatus).toBe(400);
    expect(attempts[0]?.heart).toBe(true);
    expect(attempts[0]?.authorAccountId).toBe('acc');
    expect(attempts[0]?.pr).toBeNull();
  });

  it('rejects a heart with 400 no_key when the author has no nostr public key', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = vi.fn(async (): Promise<Response> => {
      throw new Error('LNURL must not run when the author has no nostr key');
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 1, heart: true }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({ error: 'This message cannot be paid yet' });
    expect(body).not.toEqual({ error: 'You cannot send a heart to yourself' });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('no_key');
    expect(attempts[0]?.heart).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts a heart with 21 sats and uses the Spark invoice path', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    await createWalletAccount(authStore, 'author', 'bob');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    await ensureAccountNostrKey(authStore, 'author', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      accountId: 'author',
      name: 'Bob',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const bolt11 = await import('@/lib/bolt11');
    const inspectSpy = vi.spyOn(bolt11, 'inspectBolt11').mockReturnValue({
      paymentHash: 'aa'.repeat(32),
      amountMsat: 21_000,
      description: null,
      descriptionHash: 'bb'.repeat(32),
      expirySeconds: 86400,
    });
    const nip57Spy = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
          heartLimiter: new HeartRateLimiter(),
          sparkInvoices: new InMemorySparkInvoiceStore(),
        }),
      );
      const res = await app.request('/messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/invoice', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21, heart: true }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { amountSats: number; sparkInvoice: string };
      expect(body.amountSats).toBe(21);
      expect(body.sparkInvoice.startsWith('spark1')).toBe(true);
      const attempts = await messageStore.listInvoiceAttempts(10);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.result).toBe('ok');
      expect(attempts[0]?.heart).toBe(true);
      expect(attempts[0]?.amountSats).toBe(21);
    } finally {
      inspectSpy.mockRestore();
      nip57Spy.mockRestore();
    }
  });

  it('persists not_zap when LNURL returns a non-NIP-57 invoice', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '99999999-9999-4999-8999-999999999999',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const bolt11 = await import('@/lib/bolt11');
    const inspectSpy = vi.spyOn(bolt11, 'inspectBolt11').mockReturnValue({
      paymentHash: 'aa'.repeat(32),
      amountMsat: 21_000,
      description: 'Example wallet',
      descriptionHash: null,
      expirySeconds: 86400,
    });
    try {
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
        }),
      );
      const res = await app.request('/messages/99999999-9999-4999-8999-999999999999/invoice', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        error: "The author's wallet cannot receive this Bitcoin payment",
        code: 'cannot_receive',
      });
      expect(body).not.toHaveProperty('pr');
      const attempts = await messageStore.listInvoiceAttempts(10);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.result).toBe('not_zap');
      expect(attempts[0]?.httpStatus).toBe(400);
      expect(attempts[0]?.pr).toBe('lnbc21n1test');
      expect(attempts[0]?.isNip57Invoice).toBe(false);
      expect(attempts[0]?.description).toBe('Example wallet');
      expect(attempts[0]?.descriptionHash).toBeNull();
      expect(attempts[0]?.paymentHash).toBe('aa'.repeat(32));
      expect(attempts[0]?.zapRequest).not.toBeNull();
    } finally {
      inspectSpy.mockRestore();
    }
  });

  it('persists not_zap when inspectBolt11 cannot decode the invoice', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '12121212-1212-4121-8121-121212121212',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/12121212-1212-4121-8121-121212121212/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: "The author's wallet cannot receive this Bitcoin payment",
      code: 'cannot_receive',
    });
    expect(body).not.toHaveProperty('pr');
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('not_zap');
    expect(attempts[0]?.pr).toBe('lnbc21n1test');
    expect(attempts[0]?.paymentHash).toBeNull();
    expect(attempts[0]?.description).toBeNull();
    expect(attempts[0]?.descriptionHash).toBeNull();
    expect(attempts[0]?.isNip57Invoice).toBe(false);
  });

  it('persists noZap and unreachable with pr null and http 400', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const noZapFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 500 });
    };
    const appNoZap = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl: noZapFetch,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const noZapRes = await appNoZap.request(
      '/messages/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/invoice',
      {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      },
    );
    expect(noZapRes.status).toBe(400);
    expect(await noZapRes.json()).toEqual({
      error: "The author's wallet cannot receive this Bitcoin payment",
      code: 'cannot_receive',
    });
    expect((await messageStore.listInvoiceAttempts(1))[0]?.result).toBe('noZap');
    expect((await messageStore.listInvoiceAttempts(1))[0]?.pr).toBeNull();
    expect((await messageStore.listInvoiceAttempts(1))[0]?.httpStatus).toBe(400);

    const unreachableFetch = async (): Promise<Response> => new Response('{}', { status: 500 });
    const appUnreachable = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl: unreachableFetch,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const unreachableRes = await appUnreachable.request(
      '/messages/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/invoice',
      {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      },
    );
    expect(unreachableRes.status).toBe(400);
    expect(await unreachableRes.json()).toEqual({
      error: 'Could not start the Bitcoin payment',
    });
    const attempts = await messageStore.listInvoiceAttempts(2);
    expect(attempts.some((row) => row.result === 'unreachable')).toBe(true);
    expect(attempts.find((row) => row.result === 'unreachable')?.pr).toBeNull();
  });

  it('returns 404 for a non-uuid invoice id without persisting', async () => {
    const kek = new Uint8Array(32).fill(2);
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/not-a-uuid/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(404);
    expect(await messageStore.listInvoiceAttempts(10)).toHaveLength(0);
  });

  it('persists no_event when the note eventId is empty', async () => {
    const kek = new Uint8Array(32).fill(2);
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'abababab-abab-4bab-8bab-abababababab',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: '',
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/abababab-abab-4bab-8bab-abababababab/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This message cannot be paid yet' });
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('no_event');
    expect(attempts[0]?.httpStatus).toBe(400);
  });

  it('persists no_event when the note has no eventId', async () => {
    const kek = new Uint8Array(32).fill(2);
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const res = await app.request('/messages/cccccccc-cccc-4ccc-8ccc-cccccccccccc/invoice', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(res.status).toBe(400);
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('no_event');
    expect(attempts[0]?.httpStatus).toBe(400);
  });

  it('still returns 200 when recordInvoiceAttempt throws after LNURL ok', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const base = new InMemoryMessageStore();
    await base.create({
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const store: MessageStore = {
      listLatest: (limit) => base.listLatest(limit),
      listFeed: (query) => base.listFeed(query),
      listDebug: (limit) => base.listDebug(limit),
      postCountsByUtcDay: () => base.postCountsByUtcDay(),
      listHidden: (limit) => base.listHidden(limit),
      listIdsByPrefix: (prefix) => base.listIdsByPrefix(prefix),
      listPlaces: (limit) => base.listPlaces(limit),
      listShopPins: (limit) => base.listShopPins(limit),
      listLiveAssignedShops: () => base.listLiveAssignedShops(),
      listDirectChildren: (parentId) => base.listDirectChildren(parentId),
      listChildIds: (parentId) => base.listChildIds(parentId),
      listReplies: (parentId, limit, includeHidden) =>
        base.listReplies(parentId, limit, includeHidden),
      listRecentReplies: (limit) => base.listRecentReplies(limit),
      listPublishedEventIds: (limit) => base.listPublishedEventIds(limit),
      create: (row, photo) => base.create(row, photo),
      findLiveByAccountContent: (...args) => base.findLiveByAccountContent(...args),
      accountHasLivePost: (accountId, excludeId) => base.accountHasLivePost(accountId, excludeId),
      accountHasLiveTopLevelPost: (accountId, excludeId) =>
        base.accountHasLiveTopLevelPost(accountId, excludeId),
      accountHasTopLevelPost: (accountId, excludeId) =>
        base.accountHasTopLevelPost(accountId, excludeId),
      createFirstPost: (row, excludeId) => base.createFirstPost(row, excludeId),
      accountHasLiveTopLevelMediaPost: (accountId, excludeId) =>
        base.accountHasLiveTopLevelMediaPost(accountId, excludeId),
      latestLiveTopLevelMediaId: (accountId) => base.latestLiveTopLevelMediaId(accountId),
      accountHasWelcomeGift: (accountId, platformAccountId) =>
        base.accountHasWelcomeGift(accountId, platformAccountId),
      countByAccount: (accountId) => base.countByAccount(accountId),
      countByPubkey: (pubkey) => base.countByPubkey(pubkey),
      countAttributedReplies: (parentId) => base.countAttributedReplies(parentId),
      listPostsByAccount: (accountId, limit) => base.listPostsByAccount(accountId, limit),
      listPostsByPubkey: (pubkey, limit) => base.listPostsByPubkey(pubkey, limit),
      countShopsByAccount: (accountId) => base.countShopsByAccount(accountId),
      listShopsByAccount: (accountId, limit) => base.listShopsByAccount(accountId, limit),
      countShopsByPubkey: (pubkey) => base.countShopsByPubkey(pubkey),
      listShopsByPubkey: (pubkey, limit) => base.listShopsByPubkey(pubkey, limit),
      countCreditsByAccount: (accountId) => base.countCreditsByAccount(accountId),
      listCreditsByAccount: (accountId, limit) => base.listCreditsByAccount(accountId, limit),
      countCreditsByPubkey: (pubkey) => base.countCreditsByPubkey(pubkey),
      listCreditsByPubkey: (pubkey, limit) => base.listCreditsByPubkey(pubkey, limit),
      listRepliesByAccount: (accountId, limit) => base.listRepliesByAccount(accountId, limit),
      listRepliesByPubkey: (pubkey, limit) => base.listRepliesByPubkey(pubkey, limit),
      getPhoto: (id) => base.getPhoto(id),
      getExtraPhoto: (id, index) => base.getExtraPhoto(id, index),
      listExtraPhotos: (id) => base.listExtraPhotos(id),
      getPhotoContentTypes: (id) => base.getPhotoContentTypes(id),
      getPhotoSet: (id) => base.getPhotoSet(id),
      getById: (id) => base.getById(id),
      getByIds: (ids) => base.getByIds(ids),
      deleteById: (id) => base.deleteById(id),
      markDeleted: (id, at, by) => base.markDeleted(id, at, by),
      markUndeleted: (id) => base.markUndeleted(id),
      setPlace: (...args) => base.setPlace(...args),
      setShopAccount: (...args) => base.setShopAccount(...args),
      appendEdit: (row) => base.appendEdit(row),
      listEdits: (messageId) => base.listEdits(messageId),
      getByEventId: (id) => base.getByEventId(id),
      claimUnsigned: (...args) => base.claimUnsigned(...args),
      claimUnpublished: (...args) => base.claimUnpublished(...args),
      listPendingSigned: (limit) => base.listPendingSigned(limit),
      listSignedMissingPhoto: (limit) => base.listSignedMissingPhoto(limit),
      listSignedMissingVideo: (limit) => base.listSignedMissingVideo(limit),
      listSignedMissingHashtags: (limit) => base.listSignedMissingHashtags(limit),
      clearSignedEvent: (...args) => base.clearSignedEvent(...args),
      resetSignedEvent: (...args) => base.resetSignedEvent(...args),
      updateText: (...args) => base.updateText(...args),
      updatePhoto: (...args) => base.updatePhoto(...args),
      updateSignedEvent: (...args) => base.updateSignedEvent(...args),
      updatePublishState: (...args) => base.updatePublishState(...args),
      addSats: (...args) => base.addSats(...args),
      addReceivedSats: (...args) => base.addReceivedSats(...args),
      claimZapPayment: (...args) => base.claimZapPayment(...args),
      zapPaymentReceiptId: (hash) => base.zapPaymentReceiptId(hash),
      recordZapReceipt: (...args) => base.recordZapReceipt(...args),
      recordInvoiceAttempt: async () => {
        throw new Error('persist boom');
      },
      heartStats: (ids, viewer) => base.heartStats(ids, viewer),
      heartSenders: (id) => base.heartSenders(id),
      listInvoiceAttempts: (limit) => base.listInvoiceAttempts(limit),
      listInvoiceAttemptsForMessage: (messageId) => base.listInvoiceAttemptsForMessage(messageId),
      listRecentOkInvoiceAttempts: (since, limit) => base.listRecentOkInvoiceAttempts(since, limit),
      recordZapIngest: (row) => base.recordZapIngest(row),
      listZapIngests: (limit) => base.listZapIngests(limit),
      findOkInvoiceByPaymentHash: (hash) => base.findOkInvoiceByPaymentHash(hash),
      findOkInvoiceByDescription: (messageId, description) =>
        base.findOkInvoiceByDescription(messageId, description),
      listCreditPayers: (messageId) => base.listCreditPayers(messageId),
      previewCreditPayerSnapshot: (messageId, currency, through) =>
        base.previewCreditPayerSnapshot(messageId, currency, through),
      sumUnassignedCreditSats: (messageId) => base.sumUnassignedCreditSats(messageId),
      listRepayments: (messageId) => base.listRepayments(messageId),
      listLoanLedger: (accountId) => base.listLoanLedger(accountId),
      markRepaymentPaid: (row) => base.markRepaymentPaid(row),
      listRepaymentParts: (messageId) => base.listRepaymentParts(messageId),
      withAccountLocks: (accountIds, run) => base.withAccountLocks(accountIds, () => run(store)),
      withMessageLock: (messageId, run) => base.withMessageLock(messageId, () => run(store)),
      withRepaymentLock: (messageId, dayIndex, recipientAccountId, run) =>
        base.withRepaymentLock(messageId, dayIndex, recipientAccountId, run),
      markRepaymentPartPaid: (row) => base.markRepaymentPartPaid(row),
      isClaimOnlyRepaymentInvoice: (paymentHash, identity) =>
        base.isClaimOnlyRepaymentInvoice(paymentHash, identity),
      settleRepaymentPayment: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPayment(paymentHash, receiptEventId, claimedAt, settlement),
      settleRepaymentPaymentLocked: (paymentHash, receiptEventId, claimedAt, settlement) =>
        base.settleRepaymentPaymentLocked(paymentHash, receiptEventId, claimedAt, settlement),
      closeCredit: (messageId, at) => base.closeCredit(messageId, at),
      findOkInvoiceByPr: (pr) => base.findOkInvoiceByPr(pr),
      updateZapReceiptGift: (...args: Parameters<InMemoryMessageStore['updateZapReceiptGift']>) =>
        base.updateZapReceiptGift(...args),
      getZapReceiptGift: (id) => base.getZapReceiptGift(id),
      listZapReceiptsAwaitingGiftReply: (limit) => base.listZapReceiptsAwaitingGiftReply(limit),
      listInvoiceAttemptsForPayer: (payerAccountId) =>
        base.listInvoiceAttemptsForPayer(payerAccountId),
      listIndexedZapIngests: () => base.listIndexedZapIngests(),
      listAuthoredMessages: (accountId) => base.listAuthoredMessages(accountId),
      listFundedCredits: () => base.listFundedCredits(),
      listOpenConversationZapEventIds: () => base.listOpenConversationZapEventIds(),
      replacePhotos: (id, photos) => base.replacePhotos(id, photos),
      attributeZapReceipt: (receiptEventId, attribution) =>
        base.attributeZapReceipt(receiptEventId, attribution),
      recordZapper: (pubkey, receiptEventId, at) => base.recordZapper(pubkey, receiptEventId, at),
      listZapperPubkeys: () => base.listZapperPubkeys(),
      listZappers: (limit) => base.listZappers(limit),
      blockPubkeyAndHideRows: (pubkey, at, byAccountId, messageId) =>
        base.blockPubkeyAndHideRows(pubkey, at, byAccountId, messageId),
      unblockPubkeyByMessage: (messageId) => base.unblockPubkeyByMessage(messageId),
      isPubkeyBlocked: (pubkey) => base.isPubkeyBlocked(pubkey),
      isZapperPubkey: (pubkey) => base.isZapperPubkey(pubkey),
      listBlockedPubkeys: () => base.listBlockedPubkeys(),
      listBlockedPubkeyRows: (limit) => base.listBlockedPubkeyRows(limit),
      listUnattributedIndexedReceipts: (limit, before) =>
        base.listUnattributedIndexedReceipts(limit, before),
    };
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({
            callback: 'https://example.test/lnurlp/callback',
            minSendable: 1000,
            maxSendable: 10_000_000_000,
            allowsNostr: true,
            nostrPubkey: 'aa'.repeat(32),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ pr: 'lnbc21n1test' }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    await withNip57True(async () => {
      const res = await app.request('/messages/dddddddd-dddd-4ddd-8ddd-dddddddddddd/invoice', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ pr: 'lnbc21n1test', amountSats: 21, sparkInvoice: null });
      expect(parsedEvents(warn).some((e) => e['event'] === 'message.invoice.record_failed')).toBe(
        true,
      );
    });
  });

  it('persists sign_failed when signing throws', async () => {
    const { parseNostrKek } = await import('@/lib/nostr/kek');
    const { ensureAccountNostrKey } = await import('@/lib/nostr/keys');
    const signMod = await import('@/lib/nostr/sign');
    const kek = parseNostrKek('11'.repeat(32));
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const spy = vi.spyOn(signMod, 'signEventForAccount').mockRejectedValue(new Error('sign boom'));
    try {
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messageStore,
          authStore,
          now,
          nostrKek: kek,
          lnurlServer: LNURL_SERVER,
          postLimiter: new PostRateLimiter(),
          replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
          invoiceLimiter: new InvoiceRateLimiter(),
        }),
      );
      const res = await app.request('/messages/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/invoice', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 21 }),
      });
      expect(res.status).toBe(503);
      const attempts = await messageStore.listInvoiceAttempts(10);
      expect(attempts[0]?.result).toBe('sign_failed');
      expect(attempts[0]?.httpStatus).toBe(503);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('GET /messages/places', () => {
  it('returns 401 without an Authorization header', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages/places');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 409 when rules are not agreed', async () => {
    const res = await mount(await seededStore()).request('/messages/places', { headers: AUTH });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'missing_requirements', missing: ['rules'] });
  });

  it('lists live top-level pins and excludes replies, hidden notes, and rows with no place', async () => {
    const hiddenAt = new Date('2026-09-01T00:00:00.000Z');
    const same = new Date('2026-08-03T00:00:00.000Z');
    const store = new InMemoryMessageStore([
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        accountId: 'acc',
        name: 'Ada',
        text: 'pin',
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        place: { lat: 1, lng: 2, label: null, address: null },
      },
      {
        id: 'plain',
        accountId: 'acc',
        name: 'Ada',
        text: 'plain',
        createdAt: same,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
      },
      {
        id: 'reply',
        accountId: 'acc',
        name: 'Ada',
        text: 'reply',
        createdAt: same,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        parentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        place: { lat: 3, lng: 4, label: 'reply', address: null },
      },
      {
        id: 'hidden',
        accountId: 'acc',
        name: 'Ada',
        text: 'hidden',
        createdAt: same,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        deletedAt: hiddenAt,
        deletedBy: 'staff',
        place: { lat: 5, lng: 6, label: 'hid', address: null },
      },
      {
        id: 'za',
        accountId: 'acc',
        name: 'Ada',
        text: 'za',
        createdAt: same,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        place: { lat: 7, lng: 8, label: 'A', address: null },
      },
      {
        id: 'zb',
        accountId: 'acc',
        name: 'Ada',
        text: 'Cafe\n\n#21GiftsShop',
        createdAt: same,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        place: { lat: 9, lng: 10, label: 'B', address: null },
      },
    ]);
    const res = await mount(await namedStore('Ada'), store).request('/messages/places', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      places: Array<{
        id: string;
        name: string;
        createdAt: string;
        lat: number;
        lng: number;
        label: string | null;
        countryCode: string | null;
      }>;
    };
    expect(body.places.map((row) => row.id)).toEqual([
      'zb',
      'za',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    ]);
    expect(body.places[0]).toEqual({
      id: 'zb',
      name: 'Ada',
      createdAt: same.toISOString(),
      lat: 9,
      lng: 10,
      label: 'B',
      address: null,
      accountId: 'acc',
      shop: true,
      countryCode: 'NG',
      shopNpub: null,
    });
    expect(body.places[1]).toMatchObject({ shop: false, countryCode: 'NG' });
    expect(body.places[2]?.countryCode).toBeNull();
    expect(body.places[1]?.label).toBe('A');
    expect(body.places[2]?.label).toBeNull();
    expect(body.places[2]?.createdAt).toBe(new Date('2026-08-01T00:00:00.000Z').toISOString());
  });

  it('defaults limit to 1000', async () => {
    let seen: number | undefined;
    const res = await mount(
      await rulesStore(),
      throwingStore({
        listPlaces: async (limit: number) => {
          seen = limit;
          return [];
        },
      }),
    ).request('/messages/places', { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ places: [] });
    expect(seen).toBe(1000);
  });

  it('honours limit=1', async () => {
    const same = new Date(now());
    const store = new InMemoryMessageStore([
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        accountId: 'acc',
        name: 'Ada',
        text: 'pin a',
        createdAt: same,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        place: { lat: 1, lng: 2, label: null, address: null },
      },
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        accountId: 'acc',
        name: 'Ada',
        text: 'pin b',
        createdAt: same,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null },
      },
    ]);
    const res = await mount(await namedStore('Ada'), store).request('/messages/places?limit=1', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { places: Array<{ id: string }> };
    expect(body.places).toHaveLength(1);
    expect(body.places[0]?.id).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  });

  it('returns 400 for an invalid limit', async () => {
    const app = mount(await rulesStore());
    for (const limit of ['0', '1001', 'abc']) {
      const res = await app.request(`/messages/places?limit=${limit}`, { headers: AUTH });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid limit' });
    }
  });

  it('returns 503 when listPlaces throws', async () => {
    const res = await mount(
      await rulesStore(),
      throwingStore({
        listPlaces: async () => {
          throw new Error('boom');
        },
      }),
    ).request('/messages/places', { headers: AUTH });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
  });
});

describe('GET /messages/shops/public', () => {
  const SHOP_TEXT = 'Fresh coffee and cake every morning.\n\n#21GiftsShop';
  const ADDRESS = {
    street: 'Bahnhofstrasse',
    houseNumber: '1',
    postalCode: '8001',
    city: 'Zürich',
    country: 'CH',
  };
  const PIN = { lat: 47.37, lng: 8.54, label: 'Stall', address: ADDRESS };
  const TILL = { id: 'till', username: 'stall', name: 'Stall Till' };
  const KEYS = [
    'city',
    'country',
    'countryCode',
    'description',
    'houseNumber',
    'id',
    'lat',
    'lng',
    'name',
    'postalCode',
    'shopNpub',
    'street',
  ];

  function shopRow(id: string, extra: Partial<MessageRow> = {}): MessageRow {
    return {
      id,
      accountId: 'acc',
      name: 'Ada Author',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'f'.repeat(64),
      place: PIN,
      shopAccount: TILL,
      shopNpub: `npub1${id}`,
      ...extra,
    };
  }

  async function seeded(): Promise<InMemoryMessageStore> {
    const store = new InMemoryMessageStore([
      shopRow('11111111-1111-4111-8111-111111111111'),
      shopRow('22222222-2222-4222-8222-222222222222', {
        createdAt: new Date(now() + 1000),
      }),
      shopRow('33333333-3333-4333-8333-333333333333', {
        text: 'Fresh coffee and cake every morning.',
      }),
      shopRow('44444444-4444-4444-8444-444444444444', { shopNpub: null }),
      shopRow('55555555-5555-4555-8555-555555555555', { text: 'Cafe\n\n#21GiftsShop' }),
      shopRow('66666666-6666-4666-8666-666666666666', {
        place: { ...PIN, address: null },
      }),
      shopRow('77777777-7777-4777-8777-777777777777', {
        deletedAt: new Date(now()),
        deletedBy: 'staff',
      }),
      shopRow('88888888-8888-4888-8888-888888888888', {
        parentId: '11111111-1111-4111-8111-111111111111',
      }),
    ]);
    await store.updatePhoto('22222222-2222-4222-8222-222222222222', {
      contentType: 'image/webp',
      bytes: JPEG_BYTES,
    });
    return store;
  }

  it('lists only listed, complete, live top-level shops with allowlisted fields and no session', async () => {
    const res = await mount(await seededStore(), await seeded(), {
      env: { PUBLIC_BASE_URL: 'https://21.gifts' },
    }).request('/messages/shops/public');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const raw = await res.text();
    const body = JSON.parse(raw) as { shops: Array<Record<string, unknown>> };
    expect(Object.keys(body)).toEqual(['shops']);
    expect(body.shops.map((shop) => shop['id'])).toEqual([
      '22222222-2222-4222-8222-222222222222',
      '11111111-1111-4111-8111-111111111111',
    ]);
    expect(Object.keys(body.shops[0] ?? {}).sort()).toEqual([...KEYS, 'photoUrl'].sort());
    expect(Object.keys(body.shops[1] ?? {}).sort()).toEqual(KEYS);
    expect(body.shops[0]).toEqual({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Stall',
      description: 'Fresh coffee and cake every morning.',
      lat: 47.37,
      lng: 8.54,
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
      countryCode: 'CH',
      shopNpub: 'npub122222222-2222-4222-8222-222222222222',
      photoUrl: 'https://api.21.gifts/messages/22222222-2222-4222-8222-222222222222/photo.webp',
    });
    for (const leaked of ['Ada Author', 'acc', 'createdAt', 'f'.repeat(64), 'till', 'Stall Till']) {
      expect(raw).not.toContain(`"${leaked}"`);
    }
  });

  it('answers without env and ignores a bearer that is not a session', async () => {
    const res = await mount(await seededStore(), await seeded()).request('/messages/shops/public', {
      headers: { authorization: 'Bearer nope' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { shops: Array<{ photoUrl?: string }> };
    expect(body.shops).toHaveLength(2);
    expect(body.shops[0]?.photoUrl).toBe(
      '/messages/22222222-2222-4222-8222-222222222222/photo.webp',
    );
  });

  it('applies the OpenCryptoPay gate itself even when the store sends an npub', async () => {
    const res = await mount(
      await seededStore(),
      throwingStore({
        listShopPins: async () => [
          {
            id: '99999999-9999-4999-8999-999999999999',
            text: 'Cafe\n\n#21GiftsShop',
            place: PIN,
            shopNpub: 'npub1incomplete',
            photoContentType: null,
          },
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            text: SHOP_TEXT,
            place: { ...PIN, label: 'Bahnhofstrasse Stall' },
            shopNpub: 'npub1nameaddress',
            photoContentType: null,
          },
        ],
      }),
    ).request('/messages/shops/public');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ shops: [] });
  });

  it('reads the store with the 1000 cap', async () => {
    let seen: number | undefined;
    const res = await mount(
      await seededStore(),
      throwingStore({
        listShopPins: async (limit: number) => {
          seen = limit;
          return [];
        },
      }),
    ).request('/messages/shops/public');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ shops: [] });
    expect(seen).toBe(1000);
  });

  it('returns 503 and logs when the store fails', async () => {
    const res = await mount(await seededStore(), throwingStore()).request('/messages/shops/public');
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).map((event) => event['event'])).toContain(
      'messages.shops_public.failed',
    );
  });
});

describe('GET /messages/:id', () => {
  it('returns 404 for a non-uuid id', async () => {
    const res = await mount(await seededStore()).request('/messages/not-a-uuid');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 when the note is missing', async () => {
    const res = await mount(await seededStore()).request(
      '/messages/14141414-1414-4141-8141-141414141414',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 503 when getById throws', async () => {
    const res = await mount(await seededStore(), throwingStore()).request(
      '/messages/14141414-1414-4141-8141-141414141414',
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.get.failed')).toBe(true);
  });

  it('returns 503 when countAttributedReplies throws', async () => {
    const noteId = 'd0d0d0d0-d0d0-40d0-80d0-d0d0d0d0d0d0';
    const base = new InMemoryMessageStore();
    await base.create({
      id: noteId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    warn.mockClear();
    const res = await mount(
      await seededStore(),
      throwingStore({ getById: (id) => base.getById(id) }),
    ).request(`/messages/${noteId}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.get.failed')).toBe(true);
  });

  it('returns 200 with via nostr for a live external reply', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '15151515-1515-4151-8151-151515151515',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '14141414-1414-4141-8141-141414141414',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'from damus',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId: '15151515-1515-4151-8151-151515151515',
      authorPubkey: 'ab'.repeat(32),
      eventId: 'ee'.repeat(32),
    });
    await messageStore.recordZapper('ab'.repeat(32), 'receipt-legacy', new Date(now()));
    const res = await mount(new InMemoryAuthStore(), messageStore).request(
      '/messages/14141414-1414-4141-8141-141414141414',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      id: '14141414-1414-4141-8141-141414141414',
      parentId: '15151515-1515-4151-8151-151515151515',
      text: 'from damus',
      payable: false,
      via: 'nostr',
      receivedSats: 0,
      receivedAmountUsd: null,
    });
    expect(body).not.toHaveProperty('role');
    expect(body).not.toHaveProperty('accountId');
    expect(body).not.toHaveProperty('authorPubkey');
  });

  it('returns 404 for a live external reply until its pubkey is a recorded zapper', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '15151515-1515-4151-8151-151515151515',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create(
      {
        id: '14141414-1414-4141-8141-141414141414',
        accountId: null,
        name: 'aabbccdd…8899',
        text: 'from damus',
        createdAt: new Date(now()),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
        parentId: '15151515-1515-4151-8151-151515151515',
        authorPubkey: 'AB'.repeat(32),
        eventId: 'ee'.repeat(32),
      },
      undefined,
    );
    const app = mount(new InMemoryAuthStore(), messageStore);
    const before = await app.request('/messages/14141414-1414-4141-8141-141414141414');
    expect(before.status).toBe(404);
    expect(await before.json()).toEqual({ error: 'Not found' });
    await messageStore.recordZapper('ab'.repeat(32), 'receipt-late', new Date(now()));
    const after = await app.request('/messages/14141414-1414-4141-8141-141414141414');
    expect(after.status).toBe(200);
    expect(await after.json()).toMatchObject({ text: 'from damus', via: 'nostr' });
  });

  it('returns 404 for a null-account reply without an author pubkey', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '15151515-1515-4151-8151-151515151515',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '14141414-1414-4141-8141-141414141414',
      accountId: null,
      name: 'Legacy',
      text: 'hidden legacy row',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: '15151515-1515-4151-8151-151515151515',
      authorPubkey: null,
    });
    const res = await mount(new InMemoryAuthStore(), messageStore).request(
      '/messages/14141414-1414-4141-8141-141414141414',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('omits role for a top-level Damus-only note and is not payable', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '19191919-1919-4191-8191-191919191919',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'from damus',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'ab'.repeat(32),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(new InMemoryAuthStore(), messageStore).request(
      '/messages/19191919-1919-4191-8191-191919191919',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      id: '19191919-1919-4191-8191-191919191919',
      name: 'aabbccdd…8899',
      text: 'from damus',
      createdAt: new Date(now()).toISOString(),
      sats: 0,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      payable: false,
      authorCanReceive: false,
      hasPhoto: false,
      photoCount: 0,
      photoTakenAts: [],
      hasVideo: false,
      videoContentType: null,
      shopNpub: null,
      via: 'nostr',
      replyCount: 0,
      heartCount: 0,
      hearted: false,
    });
    expect(body).not.toHaveProperty('role');
    expect(body).not.toHaveProperty('accountId');
  });

  it('includes replyCount of live attributed children on a top-level note', async () => {
    const parentId = 'a0a0a0a0-a0a0-40a0-80a0-a0a0a0a0a0a0';
    const replyA = 'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1';
    const replyB = 'a2a2a2a2-a2a2-42a2-82a2-a2a2a2a2a2a2';
    const hiddenReply = 'a3a3a3a3-a3a3-43a3-83a3-a3a3a3a3a3a3';
    const unattributed = 'a4a4a4a4-a4a4-44a4-84a4-a4a4a4a4a4a4';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: replyA,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply a',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    await messageStore.create({
      id: replyB,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply b',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    await messageStore.create({
      id: hiddenReply,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden reply',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await messageStore.markDeleted(hiddenReply, new Date(now()), 'acc')).toBe(true);
    await messageStore.create({
      id: unattributed,
      accountId: null,
      name: 'Legacy',
      text: 'unattributed',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
      authorPubkey: null,
    });
    const parentRes = await mount(await namedStore('Ada'), messageStore).request(
      `/messages/${parentId}`,
    );
    expect(parentRes.status).toBe(200);
    expect(((await parentRes.json()) as { replyCount: number }).replyCount).toBe(2);
    const replyRes = await mount(await namedStore('Ada'), messageStore).request(
      `/messages/${replyA}`,
    );
    expect(replyRes.status).toBe(200);
    expect(await replyRes.json()).not.toHaveProperty('replyCount');
  });

  it('deletes a hasVideo note when the file is missing on disk', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore([
      {
        id: '5c5051d3-adba-44f9-a964-9bd0df1ce084',
        accountId: 'acc',
        name: 'Ada',
        text: 'clip gone',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: true,
        videoContentType: 'video/mp4',
      },
    ]);
    const res = await mount(authStore, messageStore).request(
      '/messages/5c5051d3-adba-44f9-a964-9bd0df1ce084',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(await messageStore.getById('5c5051d3-adba-44f9-a964-9bd0df1ce084')).toBeUndefined();
  });

  it('includes the live author role for a 21gifts note', async () => {
    const authStore = await rulesStore({ name: 'Ada' });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '16161616-1616-4161-8161-161616161616',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'ab'.repeat(32),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(authStore, messageStore).request(
      '/messages/16161616-1616-4161-8161-161616161616',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      role: string;
      payable: boolean;
      hasVideo: boolean;
      accountId?: string;
    };
    expect(body.role).toBe('basis');
    expect(body.payable).toBe(false);
    expect(body.hasVideo).toBe(false);
    expect(body.accountId).toBe('acc');
    expect(body).not.toHaveProperty('via');
  });

  it('marks a signed note with a verified wallet as payable', async () => {
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '19191919-1919-4191-8191-191919191919',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      '/messages/19191919-1919-4191-8191-191919191919',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { payable: boolean; role: string };
    expect(body.payable).toBe(true);
    expect(body.role).toBe('verified');
  });

  it('marks a signed reply with a verified wallet as payable', async () => {
    const authStore = await namedStore('Ada');
    const account = await authStore.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    const messageStore = new InMemoryMessageStore();
    const parentId = '1b1b1b1b-1b1b-41b1-81b1-1b1b1b1b1b1b';
    const replyId = '1c1c1c1c-1c1c-41c1-81c1-1c1c1c1c1c1c';
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      eventId: 'aa'.repeat(32),
    });
    await messageStore.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(authStore, messageStore, { lnurlServer: LNURL_SERVER }).request(
      `/messages/${replyId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { payable: boolean; role: string; parentId?: string };
    expect(body.payable).toBe(true);
    expect(body.role).toBe('verified');
    expect(body.parentId).toBe(parentId);
  });

  it('defaults role to basis when the author account is missing', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '1a1a1a1a-1a1a-41a1-81a1-1a1a1a1a1a1a',
      accountId: 'gone',
      name: 'Ghost',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      eventId: 'ff'.repeat(32),
    });
    const res = await mount(await seededStore(), messageStore).request(
      '/messages/1a1a1a1a-1a1a-41a1-81a1-1a1a1a1a1a1a',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { payable: boolean; role: string };
    expect(body.payable).toBe(false);
    expect(body.role).toBe('basis');
  });

  it('returns 400 when sinceReceivedSats is not a non-negative integer', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '2b2b2b2b-2b2b-42b2-82b2-2b2b2b2b2b2b',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), messageStore).request(
      '/messages/2b2b2b2b-2b2b-42b2-82b2-2b2b2b2b2b2b?sinceReceivedSats=nope',
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Expected sinceReceivedSats to be a non-negative integer',
    });
  });

  it('returns 400 when sinceSats is not a non-negative integer', async () => {
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '2b2b2b2b-2b2b-42b2-82b2-2b2b2b2b2b2b',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), messageStore).request(
      '/messages/2b2b2b2b-2b2b-42b2-82b2-2b2b2b2b2b2b?sinceSats=abc',
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Expected sinceSats to be a non-negative integer',
    });
  });

  it('returns immediately when sats already exceed sinceSats', async () => {
    const noteId = '3c3c3c3c-3c3c-43c3-83c3-3c3c3c3c3c3c';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.addSats(noteId, 21, null);
    const res = await mount(await seededStore(), messageStore, {
      waitSatsSleep: async () => {
        throw new Error('waitSatsSleep must not be called');
      },
    }).request(`/messages/${noteId}?sinceSats=20`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sats: number; replyCount: number };
    expect(body.sats).toBe(21);
    expect(body.replyCount).toBe(0);
  });

  it('waits until sats increase past sinceSats', async () => {
    const noteId = '4d4d4d4d-4d4d-44d4-84d4-4d4d4d4d4d4d';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), messageStore, {
      waitSatsSleep: async () => {
        await messageStore.addSats(noteId, 7, null);
      },
    }).request(`/messages/${noteId}?sinceSats=0`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { sats: number }).sats).toBe(7);
  });

  it('returns 200 with unchanged sats when the sinceSats wait times out', async () => {
    const noteId = '5e5e5e5e-5e5e-45e5-85e5-5e5e5e5e5e5e';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), messageStore, {
      waitSatsTimeoutMs: 0,
    }).request(`/messages/${noteId}?sinceSats=0`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { sats: number }).sats).toBe(0);
  });

  it('awaits defaultWaitSatsSleep before returning on sinceSats timeout', async () => {
    const noteId = '70707070-7070-4707-8707-707070707070';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const T = 1_700_000_000_000;
    let nowCalls = 0;
    const res = await mount(await seededStore(), messageStore, {
      waitSatsTimeoutMs: 30,
      waitSatsPollMs: 5,
      now: () => {
        nowCalls += 1;
        return nowCalls <= 2 ? T : T + 30;
      },
    }).request(`/messages/${noteId}?sinceSats=0`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { sats: number }).sats).toBe(0);
  });

  it('returns 404 when the note disappears while waiting for sinceSats', async () => {
    const noteId = '6f6f6f6f-6f6f-46f6-86f6-6f6f6f6f6f6f';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), messageStore, {
      waitSatsSleep: async () => {
        await messageStore.deleteById(noteId);
      },
      waitSatsTimeoutMs: 60_000,
    }).request(`/messages/${noteId}?sinceSats=0`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('waits until receivedSats increase past sinceReceivedSats on a live reply', async () => {
    const parentId = '8a8a8a8a-8a8a-48a8-88a8-8a8a8a8a8a8a';
    const replyId = '9b9b9b9b-9b9b-49b9-89b9-9b9b9b9b9b9b';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
      sats: 21000,
    });
    const res = await mount(await seededStore(), messageStore, {
      waitSatsSleep: async () => {
        await messageStore.addReceivedSats(replyId, 100, null);
      },
    }).request(`/messages/${replyId}?sinceReceivedSats=0`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sats: number; receivedSats: number };
    expect(body.sats).toBe(21000);
    expect(body.receivedSats).toBe(100);
  });

  it('waits when a live reply first reads receivedSats as undefined', async () => {
    const parentId = 'aa0a0a0a-0a0a-40a0-80a0-0a0a0a0a0a0a';
    const replyId = 'bb1b1b1b-1b1b-41b1-81b1-1b1b1b1b1b1b';
    const inner = new InMemoryMessageStore();
    await inner.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await inner.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
      sats: 21000,
    });
    let firstReplyRead = true;
    const messageStore = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'getById') {
          return async (id: string) => {
            const row = await target.getById(id);
            if (id === replyId && row !== undefined && firstReplyRead) {
              firstReplyRead = false;
              const copy = { ...row } as { receivedSats: number | undefined };
              copy.receivedSats = undefined;
              return copy;
            }
            return row;
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function'
          ? (value as (...args: never[]) => unknown).bind(target)
          : value;
      },
    });
    const res = await mount(await seededStore(), messageStore, {
      waitSatsSleep: async () => {
        await inner.addReceivedSats(replyId, 100, null);
      },
    }).request(`/messages/${replyId}?sinceReceivedSats=0`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sats: number; receivedSats: number };
    expect(body.sats).toBe(21000);
    expect(body.receivedSats).toBe(100);
  });

  it('ignores sinceReceivedSats on a top-level note', async () => {
    const noteId = '1c1c1c1c-1c1c-41c1-81c1-1c1c1c1c1c1c';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: noteId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), messageStore, {
      waitSatsSleep: async () => {
        throw new Error('waitSatsSleep must not be called');
      },
    }).request(`/messages/${noteId}?sinceReceivedSats=0`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sats: number };
    expect(body.sats).toBe(0);
    expect(body).not.toHaveProperty('receivedSats');
  });

  it('returns 404 for a hidden note without a session and omits deletedAt', async () => {
    const id = '81818181-8181-4181-8181-818181818181';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: true,
      videoContentType: 'video/mp4',
      ...unsignedNostrDefaults(),
    });
    expect(await messageStore.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const res = await mount(new InMemoryAuthStore(), messageStore).request(`/messages/${id}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'Not found' });
    expect(body).not.toHaveProperty('deletedAt');
  });

  it('returns 404 for a hidden note for a basis session', async () => {
    const id = '82828282-8282-4282-8282-828282828282';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    expect(await messageStore.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const res = await mount(await namedStore('Ada'), messageStore).request(`/messages/${id}`, {
      headers: AUTH,
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'Not found' });
    expect(body).not.toHaveProperty('deletedAt');
  });

  it('returns a hidden 21gifts note with hide stamps for a moderator', async () => {
    const id = '83838383-8383-4383-8383-838383838383';
    const auth = await staffStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden clip',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: true,
      videoContentType: 'video/mp4',
      ...unsignedNostrDefaults(),
    });
    expect(await messageStore.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, messageStore).request(`/messages/${id}`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['text']).toBe('hidden clip');
    expect(body['deletedAt']).toBe(new Date(now()).toISOString());
    expect(body['deletedBy']).toEqual({ id: 'acc', name: 'Ada', role: 'moderator' });
    expect(body['payable']).toBe(false);
    expect(body['accountId']).toBe('acc');
    expect(await messageStore.getById(id)).toBeDefined();
  });

  it('returns a hidden 21gifts note with hide stamps for a founder', async () => {
    const id = '84848484-8484-4484-8484-848484848484';
    const auth = await staffStore('Ada');
    const existing = await auth.getAccount('acc');
    expect(existing).toBeDefined();
    if (existing === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...existing, role: 'founder' });
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden founder',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    expect(await messageStore.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, messageStore).request(`/messages/${id}`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['text']).toBe('hidden founder');
    expect(body['deletedAt']).toBe(new Date(now()).toISOString());
    expect(body['deletedBy']).toEqual({ id: 'acc', name: 'Ada', role: 'founder' });
    expect(body['payable']).toBe(false);
    expect(body['accountId']).toBe('acc');
  });

  it('returns a hidden Damus-only note without role for staff', async () => {
    const id = '86868686-8686-4686-8686-868686868686';
    const auth = await staffStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id,
      accountId: null,
      name: 'npub',
      text: 'hidden damus',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    expect(await messageStore.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, messageStore).request(`/messages/${id}`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['text']).toBe('hidden damus');
    expect(body).not.toHaveProperty('accountId');
    expect(body).not.toHaveProperty('role');
    expect(body['deletedAt']).toBe(new Date(now()).toISOString());
  });

  it('uses basis when a hidden 21gifts author account is missing', async () => {
    const id = '87878787-8787-4787-8787-878787878787';
    const auth = await staffStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id,
      accountId: 'gone',
      name: 'Ghost',
      text: 'hidden ghost',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    expect(await messageStore.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, messageStore).request(`/messages/${id}`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['role']).toBe('basis');
    expect(body['accountId']).toBe('gone');
  });

  it('includes replyCount of live children on a staff hidden top-level note', async () => {
    const parentId = 'b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0';
    const replyA = 'b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1';
    const replyB = 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2';
    const auth = await staffStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: replyA,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply a',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    await messageStore.create({
      id: replyB,
      accountId: 'acc',
      name: 'Ada',
      text: 'reply b',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await messageStore.markDeleted(parentId, new Date(now()), 'acc')).toBe(true);
    expect(await messageStore.markUndeleted(replyA)).toBe(true);
    expect(await messageStore.markUndeleted(replyB)).toBe(true);
    const res = await mount(auth, messageStore).request(`/messages/${parentId}`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { replyCount: number }).replyCount).toBe(2);
  });

  it('omits replyCount on a staff hidden reply', async () => {
    const parentId = 'c0c0c0c0-c0c0-40c0-80c0-c0c0c0c0c0c0';
    const replyId = 'c1c1c1c1-c1c1-41c1-81c1-c1c1c1c1c1c1';
    const auth = await staffStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden reply',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await messageStore.markDeleted(replyId, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, messageStore).request(`/messages/${replyId}`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('replyCount');
  });

  it('omits deletedAt and deletedBy on a live note', async () => {
    const id = '85858585-8585-4585-8585-858585858585';
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id,
      accountId: 'acc',
      name: 'Ada',
      text: 'live',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await namedStore('Ada'), messageStore).request(`/messages/${id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('deletedAt');
    expect(body).not.toHaveProperty('deletedBy');
  });
});

describe('GET /messages/:id/replies', () => {
  it('drops replies whose video file is missing', async () => {
    const parentId = '14141414-1414-4141-8141-141414141414';
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore([
      {
        id: parentId,
        accountId: 'acc',
        name: 'Ada',
        text: 'parent',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: '15151515-1515-4151-8151-151515151515',
        accountId: 'acc',
        name: 'Ada',
        text: 'member clip a',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: true,
        videoContentType: 'video/mp4',
      },
      {
        id: '16161616-1616-4161-8161-161616161616',
        accountId: 'acc',
        name: 'Ada',
        text: 'member clip',
        createdAt: new Date(now() + 1),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: true,
        videoContentType: 'video/mp4',
      },
    ]);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [], hearts: [] });
    expect(await store.getById('15151515-1515-4151-8151-151515151515')).toBeUndefined();
    expect(await store.getById('16161616-1616-4161-8161-161616161616')).toBeUndefined();
  });

  it('returns 200 without a session and includes accountId', async () => {
    const parentId = '28282828-2828-4282-8282-282828282828';
    const replyId = '29292929-2929-4292-8292-292929292929';
    const store = new InMemoryMessageStore([
      {
        id: parentId,
        accountId: 'acc',
        name: 'Ada',
        text: 'parent',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: replyId,
        accountId: 'acc',
        name: 'Ada',
        text: 'member reply',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
    ]);
    const res = await mount(await namedStore('Ada'), store).request(
      `/messages/${parentId}/replies`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ text: string; accountId?: string; payable: boolean }>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.text).toBe('member reply');
    expect(body.messages[0]?.payable).toBe(false);
    expect(body.messages[0]?.accountId).toBe('acc');
  });

  it('returns paid hearts newest first with exact amounts and omits a missing account identity', async () => {
    const parentId = '2c2c2c2c-2c2c-42c2-82c2-2c2c2c2c2c2c';
    const auth = await namedStore('Ada');
    const author = await auth.getAccount('acc');
    expect(author).toBeDefined();
    if (author === undefined) {
      throw new Error('expected account');
    }
    await auth.createAccount({
      ...author,
      id: 'payer-two',
      linkingKey: null,
      name: 'Bob',
      username: 'bob',
      viewKey: 'b'.repeat(64),
    });
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    });
    const olderHash = 'aa'.repeat(32);
    const newerHash = 'bb'.repeat(32);
    const missingHash = 'cc'.repeat(32);
    for (const [id, payerAccountId, paymentHash, sats, createdAt, fiat] of [
      [
        'inv-older',
        'acc',
        olderHash,
        21,
        now(),
        {
          fiatPinned: true,
          amountUsd: '0.02',
          amountChf: '0.02',
          amountEur: '0.02',
          amountPhp: '1.25',
        },
      ],
      [
        'inv-newer',
        'payer-two',
        newerHash,
        1,
        now() + 1,
        {
          fiatPinned: true,
          amountUsd: '0.00',
          amountChf: '0.00',
          amountEur: '0.00',
          amountPhp: '0.00',
        },
      ],
      ['inv-missing', 'gone', missingHash, 5, now() + 2, {}],
    ] as const) {
      await store.recordInvoiceAttempt({
        id,
        createdAt: new Date(createdAt),
        messageId: parentId,
        payerAccountId,
        authorAccountId: 'acc',
        amountSats: sats,
        lightningAddress: null,
        zapRequest: null,
        result: 'ok',
        httpStatus: 200,
        pr: null,
        paymentHash,
        description: null,
        descriptionHash: null,
        isNip57Invoice: false,
        lnurlResponse: null,
        ...fiat,
        heart: true,
      });
      await store.claimZapPayment(paymentHash, `receipt-${id}`, new Date(createdAt));
    }
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: unknown[];
      hearts: Array<Record<string, unknown>>;
    };
    expect(body.messages).toEqual([]);
    expect(body.hearts).toEqual([
      {
        accountId: 'gone',
        name: '',
        sats: 5,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        createdAt: new Date(now() + 2).toISOString(),
      },
      {
        accountId: 'payer-two',
        name: 'Bob',
        username: 'bob',
        role: 'verified',
        sats: 1,
        amountUsd: '0.00',
        amountChf: '0.00',
        amountEur: '0.00',
        amountPhp: '0.00',
        createdAt: new Date(now() + 1).toISOString(),
      },
      {
        accountId: 'acc',
        name: 'Ada',
        username: 'ada',
        role: 'verified',
        sats: 21,
        amountUsd: '0.02',
        amountChf: '0.02',
        amountEur: '0.02',
        amountPhp: '1.25',
        createdAt: new Date(now()).toISOString(),
      },
    ]);
  });

  it('marks a signed reply with a verified wallet as payable in the thread', async () => {
    const parentId = '2a2a2a2a-2a2a-42a2-82a2-2a2a2a2a2a2a';
    const replyId = '2b2b2b2b-2b2b-42b2-82b2-2b2b2b2b2b2b';
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    });
    await store.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'signed reply',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      parentId,
      eventId: 'ee'.repeat(32),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    });
    const res = await mount(await namedStore('Ada'), store, { lnurlServer: LNURL_SERVER }).request(
      `/messages/${parentId}/replies`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ text: string; payable: boolean }>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.text).toBe('signed reply');
    expect(body.messages[0]?.payable).toBe(true);
  });

  it('marks a signed reply without a verified wallet as not payable in the thread', async () => {
    const parentId = '2e2e2e2e-2e2e-42e2-82e2-2e2e2e2e2e2e';
    const replyId = '2f2f2f2f-2f2f-42f2-82f2-2f2f2f2f2f2f';
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    });
    await store.create({
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'signed reply',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      parentId,
      eventId: 'ee'.repeat(32),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    });
    const authStore = await rulesStore({ name: 'Ada' });
    const res = await mount(authStore, store, { lnurlServer: LNURL_SERVER }).request(
      `/messages/${parentId}/replies`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ text: string; payable: boolean }>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.text).toBe('signed reply');
    expect(body.messages[0]?.payable).toBe(false);
  });

  it('returns 404 for a non-uuid id without a session', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages/not-a-uuid/replies');
    expect(res.status).toBe(404);
  });

  it('returns 404 for a non-uuid id', async () => {
    const res = await mount(await seededStore()).request('/messages/not-a-uuid/replies', {
      headers: AUTH,
    });
    expect(res.status).toBe(404);
  });

  it('returns 404 when the parent is missing', async () => {
    const res = await mount(await seededStore()).request(
      '/messages/14141414-1414-4141-8141-141414141414/replies',
      { headers: AUTH },
    );
    expect(res.status).toBe(404);
  });

  it('returns 503 when listing replies throws', async () => {
    const res = await mount(await seededStore(), throwingStore()).request(
      '/messages/14141414-1414-4141-8141-141414141414/replies',
      { headers: AUTH },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.replies.failed')).toBe(true);
  });

  it('returns 503 when the heart-sender lookup throws', async () => {
    const parentId = '14141414-1414-4141-8141-141414141414';
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    store.heartSenders = async () => {
      throw new Error('boom');
    };
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.replies.failed')).toBe(true);
  });

  it('returns a heart sender with an empty name when the account has no display name', async () => {
    const parentId = '2d2d2d2d-2d2d-42d2-82d2-2d2d2d2d2d2d';
    const auth = await seededStore();
    const account = await auth.getAccount('acc');
    expect(account).toBeDefined();
    await auth.updateAccount({ ...account!, username: null });
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    const paymentHash = 'dd'.repeat(32);
    await store.recordInvoiceAttempt({
      id: 'inv-nameless',
      createdAt: new Date(now()),
      messageId: parentId,
      payerAccountId: 'acc',
      authorAccountId: 'acc',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: null,
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: false,
      lnurlResponse: null,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      heart: true,
    });
    await store.claimZapPayment(paymentHash, 'receipt-nameless', new Date(now()));
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hearts: Array<Record<string, unknown>> };
    expect(body.hearts).toEqual([
      {
        accountId: 'acc',
        name: '',
        role: 'basis',
        sats: 21,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        createdAt: new Date(now()).toISOString(),
      },
    ]);
  });

  it('includes external replies with via nostr and roles only for member replies', async () => {
    const authStore = await namedStore('Ada');
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: '15151515-1515-4151-8151-151515151515',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await messageStore.create({
      id: '17171717-1717-4171-8171-171717171717',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'from damus',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId: '15151515-1515-4151-8151-151515151515',
      authorPubkey: 'ab'.repeat(32),
    });
    await messageStore.recordZapper('ab'.repeat(32), 'receipt-legacy', new Date(now()));
    await messageStore.create({
      id: '18181818-1818-4181-8181-181818181818',
      accountId: 'acc',
      name: 'Ada',
      text: 'member reply',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId: '15151515-1515-4151-8151-151515151515',
      authorPubkey: 'cd'.repeat(32),
    });
    await messageStore.create({
      id: '1d1d1d1d-1d1d-41d1-81d1-1d1d1d1d1d1d',
      accountId: 'acc',
      name: 'Ada',
      text: 'member gift reply',
      createdAt: new Date(now() + 2),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId: '15151515-1515-4151-8151-151515151515',
      authorPubkey: 'ef'.repeat(32),
      sats: 21,
      nostrPublishState: 'skipped',
    });
    await messageStore.create({
      id: '1b1b1b1b-1b1b-41b1-81b1-1b1b1b1b1b1b',
      accountId: 'gone',
      name: 'Ghost',
      text: 'orphan reply',
      createdAt: new Date(now() + 2),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId: '15151515-1515-4151-8151-151515151515',
    });
    const res = await mount(authStore, messageStore).request(
      '/messages/15151515-1515-4151-8151-151515151515/replies',
      { headers: AUTH },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{
        text: string;
        role?: string;
        accountId?: string;
        hasVideo: boolean;
        payable: boolean;
        via?: string;
      }>;
    };
    expect(body.messages).toHaveLength(4);
    const external = body.messages.find((row) => row.text === 'from damus');
    expect(external).toMatchObject({ payable: false, via: 'nostr' });
    expect(external).not.toHaveProperty('role');
    expect(external).not.toHaveProperty('accountId');
    const member = body.messages.find((row) => row.text === 'member reply');
    expect(member?.role).toBe('verified');
    expect(member?.accountId).toBe('acc');
    expect(member).not.toHaveProperty('via');
    const giftReply = body.messages.find((row) => row.text === 'member gift reply');
    expect(giftReply?.role).toBe('verified');
    expect(giftReply?.accountId).toBe('acc');
    expect(giftReply).not.toHaveProperty('via');
    const orphan = body.messages.find((row) => row.text === 'orphan reply');
    expect(orphan?.role).toBe('basis');
    expect(orphan?.accountId).toBe('gone');
    expect(orphan).not.toHaveProperty('via');
  });

  it('returns 200 with an empty-name member reply coerced to a display name', async () => {
    const parentId = '19191919-1919-4191-8191-191919191919';
    const firstId = '1a1a1a1a-1a1a-41a1-81a1-1a1a1a1a1a1a';
    const secondId = '1c1c1c1c-1c1c-41c1-81c1-1c1c1c1c1c1c';
    const authorPubkey = 'ab'.repeat(32);
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore([
      {
        id: parentId,
        accountId: 'acc',
        name: 'Ada',
        text: 'parent',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: firstId,
        accountId: 'acc',
        name: 'Ada',
        text: 'first reply',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: secondId,
        accountId: 'acc',
        name: '',
        text: 'empty name reply',
        createdAt: new Date(now() + 1),
        ...unsignedNostrDefaults(),
        parentId,
        authorPubkey,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
    ]);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; name: string; text: string }>;
    };
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0]?.id).toBe(firstId);
    expect(body.messages[0]?.name).toBe('Ada');
    expect(body.messages[0]?.text).toBe('first reply');
    expect(body.messages[1]?.id).toBe(secondId);
    expect(body.messages[1]?.name).toBe(truncatePubkeyDisplay(authorPubkey));
    expect(body.messages[1]?.text).toBe('empty name reply');
  });

  it('returns 200 skipping a reply whose createdAt is invalid', async () => {
    const parentId = '1d1d1d1d-1d1d-41d1-81d1-1d1d1d1d1d1d';
    const badId = '1e1e1e1e-1e1e-41e1-81e1-1e1e1e1e1e1e';
    const goodId = '1f1f1f1f-1f1f-41f1-81f1-1f1f1f1f1f1f';
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore([
      {
        id: parentId,
        accountId: 'acc',
        name: 'Ada',
        text: 'parent',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: badId,
        accountId: 'acc',
        name: 'Ada',
        text: 'bad date',
        createdAt: new Date(NaN),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: goodId,
        accountId: 'acc',
        name: 'Ada',
        text: 'good date',
        createdAt: new Date(now() + 1),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
    ]);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ id: string; text: string }> };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.id).toBe(goodId);
    expect(body.messages[0]?.text).toBe('good date');
  });

  it('returns 200 skipping a reply whose author lookup throws', async () => {
    const parentId = '25252525-2525-4252-8252-252525252525';
    const throwId = '26262626-2626-4262-8262-262626262626';
    const goodId = '27272727-2727-4272-8272-272727272727';
    const auth = await namedStore('Ada');
    await auth.createAccount({
      id: 'thrower',
      linkingKey: `02${'c'.repeat(64)}`,
      role: 'basis',
      name: 'Thrower',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'c'.repeat(64),
      createdAt: 1_000_001,
      rulesAgreedAt: now(),
    });
    const original = auth.getAccount.bind(auth);
    vi.spyOn(auth, 'getAccount').mockImplementation(async (id: string) => {
      if (id === 'thrower') {
        throw new Error('store down');
      }
      return original(id);
    });
    const store = new InMemoryMessageStore([
      {
        id: parentId,
        accountId: 'acc',
        name: 'Ada',
        text: 'parent',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: throwId,
        accountId: 'thrower',
        name: 'Thrower',
        text: 'throwing lookup',
        createdAt: new Date(now()),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
      {
        id: goodId,
        accountId: 'acc',
        name: 'Ada',
        text: 'good sibling',
        createdAt: new Date(now() + 1),
        ...unsignedNostrDefaults(),
        parentId,
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
      },
    ]);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ id: string; text: string }> };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.id).toBe(goodId);
    expect(body.messages[0]?.text).toBe('good sibling');
  });

  it('serializes a listed external reply with via and leaves it absent on the member', async () => {
    const parentId = '20202020-2020-4202-8202-202020202020';
    const memberId = '21212121-2121-4212-8212-212121212121';
    const auth = await namedStore('Ada');
    const parent = {
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    };
    const member = {
      id: memberId,
      accountId: 'acc',
      name: 'Ada',
      text: 'member reply',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      parentId,
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    };
    const damusOnly = {
      id: '22222222-2222-4222-8222-222222222222',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'from damus',
      createdAt: new Date(now() + 1),
      ...unsignedNostrDefaults(),
      parentId,
      authorPubkey: 'ab'.repeat(32),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    };
    const base = new InMemoryMessageStore([parent, member]);
    const store = throwingStore({
      getById: (id) => base.getById(id),
      listReplies: async () => [member, damusOnly],
      listRecentReplies: async () => [],
      deleteById: (id) => base.deleteById(id),
      heartStats: (ids, viewer) => base.heartStats(ids, viewer),
      heartSenders: (id) => base.heartSenders(id),
    });
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; text: string; via?: string }>;
    };
    expect(body.messages).toHaveLength(2);
    const listedMember = body.messages.find((row) => row.id === memberId);
    expect(listedMember?.text).toBe('member reply');
    expect(listedMember).not.toHaveProperty('via');
    expect(body.messages.find((row) => row.id === damusOnly.id)).toMatchObject({
      text: 'from damus',
      via: 'nostr',
    });
  });

  it('returns 503 when deleting a missing-video reply throws', async () => {
    const parentId = '23232323-2323-4232-8232-232323232323';
    const replyId = '24242424-2424-4242-8242-242424242424';
    const auth = await namedStore('Ada');
    const parent = {
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
    };
    const missingVideo = {
      id: replyId,
      accountId: 'acc',
      name: 'Ada',
      text: 'missing clip',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      parentId,
      hasPhoto: false,
      hasVideo: true,
      videoContentType: 'video/mp4' as const,
    };
    const base = new InMemoryMessageStore([parent, missingVideo]);
    const store = throwingStore({
      getById: (id) => base.getById(id),
      listReplies: async () => [missingVideo],
      listRecentReplies: async () => [],
      heartSenders: (id) => base.heartSenders(id),
    });
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.replies.failed')).toBe(true);
  });

  it('returns 404 when the parent is hidden without a staff session', async () => {
    const parentId = '86868686-8686-4686-8686-868686868686';
    const childId = '87878787-8787-4787-8787-878787878787';
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: childId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden child',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await store.markDeleted(parentId, new Date(now()), 'acc')).toBe(true);
    const res = await mount(await namedStore('Ada'), store).request(
      `/messages/${parentId}/replies`,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns hidden children with hide stamps for a moderator session', async () => {
    const parentId = '88888888-8888-4888-8888-888888888888';
    const childId = '89898989-8989-4989-8989-898989898989';
    const auth = await staffStore('Ada');
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: childId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden child',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await store.markDeleted(parentId, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<Record<string, unknown>>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.['text']).toBe('hidden child');
    expect(body.messages[0]?.['deletedAt']).toBe(new Date(now()).toISOString());
    expect(body.messages[0]?.['deletedBy']).toEqual({
      id: 'acc',
      name: 'Ada',
      role: 'moderator',
    });
    expect(body.messages[0]?.['payable']).toBe(false);
    expect(body.messages[0]?.['accountId']).toBe('acc');
  });

  it('returns hidden children under a live parent for a moderator session', async () => {
    const parentId = '88888888-8888-4888-8888-888888888888';
    const childId = '89898989-8989-4989-8989-898989898989';
    const auth = await staffStore('Ada');
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: childId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden child',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await store.markDeleted(childId, new Date(now()), 'acc')).toBe(true);
    expect((await store.getById(parentId))?.deletedAt).toBeNull();
    const unsigned = await mount(auth, store).request(`/messages/${parentId}/replies`);
    expect(unsigned.status).toBe(200);
    expect(
      ((await unsigned.json()) as { messages: Array<{ id: string }> }).messages.map(
        (row) => row.id,
      ),
    ).toEqual([]);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<Record<string, unknown>> };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.['id']).toBe(childId);
    expect(body.messages[0]?.['deletedAt']).toBe(new Date(now()).toISOString());
  });

  it('omits a hidden child that cannot serialize and still 200', async () => {
    const parentId = '88888888-8888-4888-8888-888888888888';
    const childId = '89898989-8989-4989-8989-898989898989';
    const badId = '87878787-8787-4878-8878-878787878787';
    const auth = await staffStore('Ada');
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: childId,
      accountId: 'acc',
      name: 'Ada',
      text: 'hidden child',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    await store.create({
      id: badId,
      accountId: 'acc',
      name: 'Ada',
      text: 'bad child',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await store.markDeleted(parentId, new Date(now()), 'acc')).toBe(true);
    const wrapped: MessageStore = throwingStore({
      getById: (id) => store.getById(id),
      listReplies: async (parent, limit, includeHidden) => {
        const rows = await store.listReplies(parent, limit, includeHidden);
        return rows.map((row) =>
          row.id === badId ? { ...row, createdAt: new Date(Number.NaN) } : row,
        );
      },
      listRecentReplies: (limit) => store.listRecentReplies(limit),
      heartStats: (ids, viewer) => store.heartStats(ids, viewer),
      heartSenders: (id) => store.heartSenders(id),
    });
    const res = await mount(auth, wrapped).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<Record<string, unknown>>;
    };
    expect(body.messages.map((row) => row['id'])).toEqual([childId]);
  });

  it('uses basis when a hidden child author account is missing', async () => {
    const parentId = '88888888-8888-4888-8888-888888888888';
    const childId = '89898989-8989-4989-8989-898989898989';
    const auth = await staffStore('Ada');
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: childId,
      accountId: 'gone',
      name: 'Ghost',
      text: 'hidden child',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
    });
    expect(await store.markDeleted(parentId, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<Record<string, unknown>> };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.['role']).toBe('basis');
  });

  it('serializes a hidden zapper child without looking up an account', async () => {
    const parentId = '88888888-8888-4888-8888-888888888888';
    const childId = '89898989-8989-4989-8989-898989898989';
    const auth = await staffStore('Ada');
    const store = new InMemoryMessageStore();
    await store.create({
      id: parentId,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create({
      id: childId,
      accountId: null,
      name: 'Visitor',
      text: 'hidden zapper',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      parentId,
      authorPubkey: 'ab'.repeat(32),
    });
    await store.recordZapper('ab'.repeat(32), 'receipt-hidden', new Date(now()));
    expect(await store.markDeleted(parentId, new Date(now()), 'acc')).toBe(true);
    const res = await mount(auth, store).request(`/messages/${parentId}/replies`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<Record<string, unknown>> };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.['text']).toBe('hidden zapper');
    expect(body.messages[0]?.['via']).toBe('nostr');
    expect(body.messages[0]).not.toHaveProperty('accountId');
    expect(body.messages[0]).not.toHaveProperty('role');
    expect(body.messages[0]?.['payable']).toBe(false);
    expect(body.messages[0]?.['deletedAt']).toBe(new Date(now()).toISOString());
  });
});

describe('GET /messages/:id/photo', () => {
  it('returns 404 without an Authorization header when no photo exists', async () => {
    const res = await mount(new InMemoryAuthStore()).request(
      '/messages/00000000-0000-0000-0000-000000000000/photo',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Photo not found' });
  });

  it('returns bytes without a bearer when the photo exists', async () => {
    const store = new InMemoryMessageStore();
    await store.create(
      {
        id: '00000000-0000-4000-8000-000000000001',
        accountId: 'acc',
        name: 'Ada',
        text: '',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    const res = await mount(await seededStore(), store).request(
      '/messages/00000000-0000-4000-8000-000000000001/photo',
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=86400');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Content-Disposition')).toBe('inline; filename="photo.jpg"');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG_BYTES);
  });

  it('withholds the photo of an external reply until its pubkey is a recorded zapper', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      id: '15151515-1515-4151-8151-151515151515',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create(
      {
        id: '14141414-1414-4141-8141-141414141414',
        accountId: null,
        name: 'aabbccdd…8899',
        text: 'from damus',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
        parentId: '15151515-1515-4151-8151-151515151515',
        authorPubkey: 'AB'.repeat(32),
        eventId: 'ee'.repeat(32),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    const app = mount(await seededStore(), store);
    for (const path of ['photo', 'photo.jpg']) {
      const before = await app.request(`/messages/14141414-1414-4141-8141-141414141414/${path}`);
      expect(before.status).toBe(404);
      expect(await before.json()).toEqual({ error: 'Photo not found' });
    }
    await store.recordZapper('ab'.repeat(32), 'receipt-late', new Date(now()));
    const after = await app.request('/messages/14141414-1414-4141-8141-141414141414/photo');
    expect(after.status).toBe(200);
    expect(new Uint8Array(await after.arrayBuffer())).toEqual(JPEG_BYTES);
  });

  it('withholds the photo of a reply with neither an account nor an author pubkey', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      id: '15151515-1515-4151-8151-151515151515',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create(
      {
        id: '14141414-1414-4141-8141-141414141414',
        accountId: null,
        name: 'ghost',
        text: '',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
        parentId: '15151515-1515-4151-8151-151515151515',
        authorPubkey: null,
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    const res = await mount(await seededStore(), store).request(
      '/messages/14141414-1414-4141-8141-141414141414/photo',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Photo not found' });
  });

  it('serves the same bytes at /photo.jpg so Damus treats the URL as an image', async () => {
    const store = new InMemoryMessageStore();
    await store.create(
      {
        id: '00000000-0000-4000-8000-000000000001',
        accountId: 'acc',
        name: 'Ada',
        text: '',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    const res = await mount(await seededStore(), store).request(
      '/messages/00000000-0000-4000-8000-000000000001/photo.jpg',
    );
    const jpeg = await mount(await seededStore(), store).request(
      '/messages/00000000-0000-4000-8000-000000000001/photo.jpeg',
    );
    expect(res.status).toBe(200);
    expect(jpeg.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG_BYTES);
  });

  it('names png and webp files from the stored type', async () => {
    const store = new InMemoryMessageStore();
    const pngId = '00000000-0000-4000-8000-000000000002';
    const webpId = '00000000-0000-4000-8000-000000000003';
    await store.create(
      {
        id: pngId,
        accountId: 'acc',
        name: 'Ada',
        text: '',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
    );
    await store.create(
      {
        id: webpId,
        accountId: 'acc',
        name: 'Ada',
        text: '',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/webp', bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
    );
    const png = await mount(await seededStore(), store).request(`/messages/${pngId}/photo.png`);
    const webp = await mount(await seededStore(), store).request(`/messages/${webpId}/photo.webp`);
    expect(png.headers.get('Content-Disposition')).toBe('inline; filename="photo.png"');
    expect(webp.headers.get('Content-Disposition')).toBe('inline; filename="photo.webp"');
  });

  it('returns 404 when the photo is missing', async () => {
    const res = await mount(await seededStore()).request(
      '/messages/00000000-0000-0000-0000-000000000000/photo',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Photo not found' });
  });

  it('returns 404 when a live text-only note has no photo bytes', async () => {
    const store = new InMemoryMessageStore();
    const id = '00000000-0000-4000-8000-0000000000a1';
    await store.create({
      id,
      accountId: 'acc',
      name: 'Ada',
      text: 'note',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), store).request(`/messages/${id}/photo`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Photo not found' });
  });

  it('returns 404 for a non-UUID id without calling the store', async () => {
    const getPhoto = vi.fn(async () => {
      throw new Error('boom');
    });
    const res = await mount(await seededStore(), throwingStore({ getPhoto })).request(
      '/messages/not-a-uuid/photo',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Photo not found' });
    expect(getPhoto).not.toHaveBeenCalled();
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.photo.failed')).toBe(false);
  });

  it('returns 404 when the extra still file param fails the index regex', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const app = mount(await seededStore());
    const zero = await app.request(`/messages/${id}/photo/0.jpg`);
    expect(zero.status).toBe(404);
    expect(await zero.json()).toEqual({ error: 'Photo not found' });
    const foo = await app.request(`/messages/${id}/photo/foo.jpg`);
    expect(foo.status).toBe(404);
    expect(await foo.json()).toEqual({ error: 'Photo not found' });
  });

  it('returns 503 and logs when getPhoto throws', async () => {
    const res = await mount(
      await seededStore(),
      throwingStore({
        listLatest: async () => [],
        listFeed: async () => [],
        create: async (row) => row,
      }),
    ).request('/messages/00000000-0000-0000-0000-000000000000/photo');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.photo.failed')).toBe(true);
  });

  it('returns 404 for a hidden photo without a staff session', async () => {
    const id = '8a8a8a8a-8a8a-48a8-8a8a-8a8a8a8a8a8a';
    const store = new InMemoryMessageStore();
    await store.create(
      {
        id,
        accountId: 'acc',
        name: 'Ada',
        text: '',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    expect(await store.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const unauth = await mount(new InMemoryAuthStore(), store).request(`/messages/${id}/photo`);
    expect(unauth.status).toBe(404);
    expect(await unauth.json()).toEqual({ error: 'Photo not found' });
    const basis = await mount(await namedStore('Ada'), store).request(`/messages/${id}/photo`, {
      headers: AUTH,
    });
    expect(basis.status).toBe(404);
    expect(await basis.json()).toEqual({ error: 'Photo not found' });
  });

  it('returns hidden photo bytes for a moderator session', async () => {
    const id = '8b8b8b8b-8b8b-48b8-8b8b-8b8b8b8b8b8b';
    const store = new InMemoryMessageStore();
    await store.create(
      {
        id,
        accountId: 'acc',
        name: 'Ada',
        text: '',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    expect(await store.markDeleted(id, new Date(now()), 'acc')).toBe(true);
    const res = await mount(await staffStore('Ada'), store).request(`/messages/${id}/photo`, {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Vary')).toBe('Authorization');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Content-Disposition')).toBe('inline; filename="photo.jpg"');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG_BYTES);
  });
});

describe('forum video', () => {
  const mp4 = (): Uint8Array => {
    const bytes = new Uint8Array(32);
    bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    return bytes;
  };

  const box = (type: string, payload: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, out.byteLength);
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    out.set(payload, 8);
    return out;
  };

  const mdatFirstMp4 = (): Uint8Array => {
    const ftypPayload = new Uint8Array(16);
    ftypPayload.set([0x69, 0x73, 0x6f, 0x6d], 0);
    ftypPayload.set([0x69, 0x73, 0x6f, 0x6d], 8);
    const ftyp = box('ftyp', ftypPayload);
    const mdat = box('mdat', new Uint8Array([1, 2, 3, 4]));
    const stcoPayload = new Uint8Array(12);
    const stcoView = new DataView(stcoPayload.buffer);
    stcoView.setUint32(4, 1);
    stcoView.setUint32(8, ftyp.byteLength + 8);
    const stco = box('stco', stcoPayload);
    const moov = box('moov', box('trak', box('mdia', box('minf', box('stbl', stco)))));
    const out = new Uint8Array(ftyp.byteLength + mdat.byteLength + moov.byteLength);
    out.set(ftyp, 0);
    out.set(mdat, ftyp.byteLength);
    out.set(moov, ftyp.byteLength + mdat.byteLength);
    return out;
  };

  const topLevelTypes = (bytes: Uint8Array): string[] => {
    const types: string[] = [];
    let offset = 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    while (offset + 8 <= bytes.byteLength) {
      const size = view.getUint32(offset);
      if (size < 8 || offset + size > bytes.byteLength) {
        break;
      }
      types.push(
        String.fromCharCode(
          bytes[offset + 4] as number,
          bytes[offset + 5] as number,
          bytes[offset + 6] as number,
          bytes[offset + 7] as number,
        ),
      );
      offset += size;
    }
    return types;
  };

  it('collapses a repeated multipart video+text post to the same id', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const limiter = new PostRateLimiter();
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store,
        authStore: auth,
        now,
        postLimiter: limiter,
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const buildForm = (): FormData => {
      const form = new FormData();
      form.set('text', 'clip');
      form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
      form.set('poster', new File([JPEG_BYTES], 'poster.jpg', { type: 'image/jpeg' }));
      return form;
    };
    const first = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: buildForm(),
    });
    expect(first.status).toBe(200);
    const firstId = ((await first.json()) as { id: string }).id;
    const second = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: buildForm(),
    });
    expect(second.status).toBe(200);
    expect(((await second.json()) as { id: string }).id).toBe(firstId);
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('accepts multipart video and serves Range', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const app = mount(auth, store);
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    form.set('poster', new File([JPEG_BYTES], 'poster.jpg', { type: 'image/jpeg' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as {
      id: string;
      hasVideo: boolean;
      hasPhoto: boolean;
      videoContentType: string | null;
    };
    expect(created.hasVideo).toBe(true);
    expect(created.hasPhoto).toBe(true);
    expect(created.videoContentType).toBe('video/mp4');
    const publicGet = await app.request(`/messages/${created.id}`);
    expect(publicGet.status).toBe(200);
    expect(((await publicGet.json()) as { hasVideo: boolean }).hasVideo).toBe(true);
    const full = await app.request(`/messages/${created.id}/video.mp4`);
    expect(full.status).toBe(200);
    expect(full.headers.get('Accept-Ranges')).toBe('bytes');
    expect(full.headers.get('Content-Type')).toBe('video/mp4');
    const fullBody = new Uint8Array(await full.arrayBuffer());
    expect(full.headers.get('Content-Length')).toBe(String(fullBody.byteLength));
    const ranged = await app.request(`/messages/${created.id}/video.mp4`, {
      headers: { Range: 'bytes=0-3' },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('Content-Range')?.startsWith('bytes 0-3/')).toBe(true);
    expect(ranged.headers.get('Content-Length')).toBe('4');
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(mp4().subarray(0, 4));
    const mid = await app.request(`/messages/${created.id}/video.mp4`, {
      headers: { Range: 'bytes=8-11' },
    });
    expect(mid.status).toBe(206);
    expect(mid.headers.get('Content-Range')).toBe(`bytes 8-11/${fullBody.byteLength}`);
    expect(mid.headers.get('Content-Length')).toBe('4');
    expect(new Uint8Array(await mid.arrayBuffer())).toEqual(fullBody.slice(8, 12));
    expect((await app.request(`/messages/${created.id}/video.webm`)).status).toBe(404);
    expect((await app.request('/messages/not-a-uuid/video.mp4')).status).toBe(404);
  });

  it('withholds the video of an external reply until its pubkey is a recorded zapper', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      id: '15151515-1515-4151-8151-151515151515',
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
    });
    await store.create(
      {
        id: '14141414-1414-4141-8141-141414141414',
        accountId: null,
        name: 'aabbccdd…8899',
        text: 'from damus',
        createdAt: new Date(now()),
        hasPhoto: false,
        hasVideo: true,
        videoContentType: 'video/mp4',
        ...unsignedNostrDefaults(),
        parentId: '15151515-1515-4151-8151-151515151515',
        authorPubkey: 'AB'.repeat(32),
        eventId: 'ee'.repeat(32),
      },
      undefined,
      { contentType: 'video/mp4', bytes: mp4() },
    );
    const app = mount(await seededStore(), store);
    try {
      const before = await app.request('/messages/14141414-1414-4141-8141-141414141414/video.mp4');
      expect(before.status).toBe(404);
      expect(await before.json()).toEqual({ error: 'Video not found' });
      await store.recordZapper('ab'.repeat(32), 'receipt-late', new Date(now()));
      const after = await app.request('/messages/14141414-1414-4141-8141-141414141414/video.mp4');
      expect(after.status).toBe(200);
      expect(after.headers.get('Content-Type')).toBe('video/mp4');
    } finally {
      await removeForumVideo('14141414-1414-4141-8141-141414141414', 'video/mp4');
    }
  });

  it('heals mdat-first mp4 on GET and rewrites the file', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const app = mount(auth, store);
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    const path = videoFilePath(resolveMediaDir(), created.id, 'video/mp4');
    const mdatFirst = mdatFirstMp4();
    await writeFile(path, mdatFirst);
    expect(topLevelTypes(mdatFirst)).toEqual(['ftyp', 'mdat', 'moov']);
    const full = await app.request(`/messages/${created.id}/video.mp4`);
    expect(full.status).toBe(200);
    expect(full.headers.get('Content-Type')).toBe('video/mp4');
    const body = new Uint8Array(await full.arrayBuffer());
    expect(full.headers.get('Content-Length')).toBe(String(body.byteLength));
    expect(topLevelTypes(body)).toEqual(['ftyp', 'moov', 'mdat']);
    expect(topLevelTypes(new Uint8Array(await readFile(path)))).toEqual(['ftyp', 'moov', 'mdat']);
    const again = await app.request(`/messages/${created.id}/video.mp4`);
    expect(again.status).toBe(200);
    expect(again.headers.get('Content-Length')).toBe(
      String((await again.arrayBuffer()).byteLength),
    );
  });

  it('rejects an oversized poster part before decoding', async () => {
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    form.set('poster', new File([new Uint8Array(1_048_577)], 'poster.jpg', { type: 'image/jpeg' }));
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
  });

  it('still returns 200 when video push enqueue throws', async () => {
    const authStore = await namedStore('Ada');
    const pushStore = new InMemoryPushStore();
    pushStore.enqueue = async () => {
      throw new Error('enqueue failed');
    };
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/other',
      accountId: 'other',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore,
        now,
        pushStore,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(parsedEvents(warn).some((e) => e['event'] === 'push.enqueue.failed')).toBe(true);
  });

  it('enqueues a forum push for other subscribed accounts after a video post', async () => {
    const authStore = await namedStore('Ada');
    const pushStore = new InMemoryPushStore();
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/other',
      accountId: 'other',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    await pushStore.upsertSubscription({
      endpoint: 'https://push.example/author',
      accountId: 'acc',
      p256dh: 'p256dh',
      auth: 'authkey',
      createdAt: new Date(now()),
      sessionToken: null,
    });
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: new InMemoryMessageStore(),
        authStore,
        now,
        pushStore,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
      }),
    );
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const claimed = await pushStore.claimPending(20, now() + 1, 60_000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.accountId).toBe('other');
    expect(claimed[0]?.type).toBe('forum');
  });

  it('rejects an oversized video part before decoding', async () => {
    const form = new FormData();
    form.set('text', 'clip');
    const file = new File([new Uint8Array(32 * 1024 * 1024 + 1)], 'clip.mp4', {
      type: 'video/mp4',
    });
    form.set('video', file);
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
  });

  it('rejects overlong multipart text', async () => {
    const form = new FormData();
    form.set('text', 'a'.repeat(MESSAGE_MAX_LENGTH + 1));
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
  });

  it('rejects empty multipart', async () => {
    const empty = new FormData();
    empty.set('text', '   ');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: empty,
    });
    expect(res.status).toBe(400);
  });

  it('rejects a multipart ask that mixes styles or cannot be priced', async () => {
    const both = new FormData();
    both.set('text', 'ask');
    both.set('goalSats', '21');
    both.set('goalCurrency', 'USD');
    both.set('goalAmount', '1');
    const mixed = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: both,
    });
    expect(mixed.status).toBe(400);
    expect(await mixed.json()).toEqual({
      error: 'Send either goalSats or both goalCurrency and goalAmount',
    });
    const blank = new FormData();
    blank.set('text', 'ask');
    blank.set('goalCurrency', '   ');
    blank.set('goalAmount', '1');
    const spaced = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: blank,
    });
    expect(spaced.status).toBe(400);
    const file = new FormData();
    file.set('text', 'ask');
    file.set('goalCurrency', new File(['USD'], 'currency.txt', { type: 'text/plain' }));
    file.set('goalAmount', '1');
    const uploaded = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: file,
    });
    expect(uploaded.status).toBe(400);
    expect(await uploaded.json()).toEqual({
      error: 'Send either goalSats or both goalCurrency and goalAmount',
    });
    const fiat = new FormData();
    fiat.set('text', 'ask');
    fiat.set('goalCurrency', 'USD');
    fiat.set('goalAmount', '1');
    const unpriced = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: fiat,
    });
    expect(unpriced.status).toBe(400);
    expect(await unpriced.json()).toEqual({ error: 'Ask amount is unavailable' });
  });

  it('posts a multipart note with a valid goalSats', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalSats', '21000');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { goalSats?: number };
    expect(created.goalSats).toBe(21000);
    expect(created).not.toHaveProperty('goalRepayable');
    expect(created).not.toHaveProperty('goalTermDays');
    const emptyGoal = new FormData();
    emptyGoal.set('text', 'plain');
    emptyGoal.set('goalSats', '');
    const omitted = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: emptyGoal,
    });
    expect(omitted.status).toBe(200);
    expect(await omitted.json()).not.toHaveProperty('goalSats');
  });

  it('posts a multipart note with goalSats and goalRepayable true', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalSats', '21000');
    form.set('goalRepayable', 'true');
    form.set('goalTermDays', '30');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as {
      goalSats?: number;
      goalRepayable?: true;
      goalTermDays?: number;
    };
    expect(created.goalSats).toBe(21000);
    expect(created.goalRepayable).toBe(true);
    expect(created.goalTermDays).toBe(30);
  });

  it('omits goalRepayable when multipart goalRepayable is empty on an ask', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalSats', '21000');
    form.set('goalRepayable', '');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created).not.toHaveProperty('goalRepayable');
    expect(created).not.toHaveProperty('goalTermDays');
  });

  it('returns 400 when multipart goalRepayable is not true', async () => {
    const app = mount(await namedStore('Ada'));
    for (const goalRepayable of ['false', 'yes']) {
      const form = new FormData();
      form.set('text', 'ask');
      form.set('goalSats', '21000');
      form.set('goalRepayable', goalRepayable);
      const res = await app.request('/messages', {
        method: 'POST',
        headers: AUTH,
        body: form,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Ask obligation must be true' });
    }
  });

  it('returns 400 when multipart goalRepayable is true without an ask', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalRepayable', 'true');
    form.set('goalTermDays', '30');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A repayment obligation needs an ask' });
  });

  it('posts a multipart note with goalSats, goalRepayable true, and goalTermDays 3650', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalSats', '21000');
    form.set('goalRepayable', 'true');
    form.set('goalTermDays', '3650');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { goalTermDays?: number };
    expect(created.goalTermDays).toBe(3650);
  });

  it('returns 400 when multipart goalTermDays is not a whole number of days from 1 to 3650', async () => {
    const app = mount(await namedStore('Ada'));
    for (const goalTermDays of ['0', 'no', '3651']) {
      const form = new FormData();
      form.set('text', 'ask');
      form.set('goalSats', '21000');
      form.set('goalRepayable', 'true');
      form.set('goalTermDays', goalTermDays);
      const res = await app.request('/messages', {
        method: 'POST',
        headers: AUTH,
        body: form,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Ask term must be a whole number of days from 1 to 3650',
      });
    }
  });

  it('treats an empty multipart goalTermDays as no term', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalSats', '21000');
    form.set('goalRepayable', 'true');
    form.set('goalTermDays', '');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A repayable ask needs a term in days' });
  });

  it('returns 400 when multipart goalTermDays is set without goalRepayable', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalSats', '21000');
    form.set('goalTermDays', '30');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A repayment term needs a repayable ask' });
  });

  it('returns 400 when multipart goalRepayable is true without a term', async () => {
    const form = new FormData();
    form.set('text', 'ask');
    form.set('goalSats', '21000');
    form.set('goalRepayable', 'true');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A repayable ask needs a term in days' });
  });

  it('posts a multipart note with a valid place pin', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', '47.3');
    form.set('placeLng', '8.5');
    form.set('placeLabel', 'Zürich');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { place?: { lat: number; lng: number; label: string } }).place,
    ).toEqual({ lat: 47.3, lng: 8.5, label: 'Zürich', address: null });
  });

  it('posts a multipart shop pin with a complete address', async () => {
    const form = new FormData();
    form.set('text', 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop');
    form.set('shopUsername', 'ada');
    form.set('placeLat', '47.3');
    form.set('placeLng', '8.5');
    form.set('placeLabel', 'Stall');
    form.set('placeStreet', 'Bahnhofstrasse');
    form.set('placeHouseNumber', '1');
    form.set('placePostalCode', '8001');
    form.set('placeCity', 'Zürich');
    form.set('placeCountry', 'CH');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { place: unknown }).place).toEqual({
      lat: 47.3,
      lng: 8.5,
      label: 'Stall',
      address: {
        street: 'Bahnhofstrasse',
        houseNumber: '1',
        postalCode: '8001',
        city: 'Zürich',
        country: 'CH',
      },
    });
  });

  it('returns 400 when a multipart shop pin is missing the address or the description', async () => {
    const noAddress = new FormData();
    noAddress.set(
      'text',
      'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop',
    );
    noAddress.set('placeLat', '47.3');
    noAddress.set('placeLng', '8.5');
    noAddress.set('placeLabel', 'Stall');
    const noAddressRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: noAddress,
    });
    expect(noAddressRes.status).toBe(400);
    expect(await noAddressRes.json()).toEqual({ error: 'Shop address is required' });

    const shortText = new FormData();
    shortText.set('text', 'Open #21GiftsShop');
    shortText.set('placeLat', '47.3');
    shortText.set('placeLng', '8.5');
    shortText.set('placeLabel', 'Stall');
    shortText.set('placeStreet', 'Bahnhofstrasse');
    shortText.set('placeHouseNumber', '1');
    shortText.set('placePostalCode', '8001');
    shortText.set('placeCity', 'Zürich');
    shortText.set('placeCountry', 'CH');
    const shortTextRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: shortText,
    });
    expect(shortTextRes.status).toBe(400);
    expect(await shortTextRes.json()).toEqual({
      error: 'Shop description must be 20 to 1000 characters and longer than the shop name',
    });
  });

  it('returns 400 when one multipart address field is set without the rest', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', '47.3');
    form.set('placeLng', '8.5');
    form.set('placeStreet', 'Bahnhofstrasse');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Place address is invalid' });
  });

  it('returns 400 when a multipart address is sent without coordinates', async () => {
    const auth = await namedStore('Ada');
    const messages = new InMemoryMessageStore();
    const app = mount(auth, messages);
    const streetOnly = new FormData();
    streetOnly.set('text', 'pin');
    streetOnly.set('placeStreet', 'Bahnhofstrasse');
    const streetOnlyRes = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: streetOnly,
    });
    expect(streetOnlyRes.status).toBe(400);
    expect(await streetOnlyRes.json()).toEqual({
      error: 'Place must be a latitude and longitude',
    });

    const fullAddress = new FormData();
    fullAddress.set('text', 'pin');
    fullAddress.set('placeStreet', 'Bahnhofstrasse');
    fullAddress.set('placeHouseNumber', '1');
    fullAddress.set('placePostalCode', '8001');
    fullAddress.set('placeCity', 'Zürich');
    fullAddress.set('placeCountry', 'CH');
    const fullAddressRes = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: fullAddress,
    });
    expect(fullAddressRes.status).toBe(400);
    expect(await fullAddressRes.json()).toEqual({
      error: 'Place must be a latitude and longitude',
    });
    expect(await messages.listLatest(10)).toHaveLength(0);
  });

  it('returns 400 when multipart place is incomplete or out of range', async () => {
    const onlyLat = new FormData();
    onlyLat.set('text', 'pin');
    onlyLat.set('placeLat', '47.3');
    const onlyLatRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: onlyLat,
    });
    expect(onlyLatRes.status).toBe(400);
    expect(await onlyLatRes.json()).toEqual({ error: 'Place must be a latitude and longitude' });

    const onlyLng = new FormData();
    onlyLng.set('text', 'pin');
    onlyLng.set('placeLng', '8.5');
    const onlyLngRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: onlyLng,
    });
    expect(onlyLngRes.status).toBe(400);
    expect(await onlyLngRes.json()).toEqual({ error: 'Place must be a latitude and longitude' });

    const outOfRange = new FormData();
    outOfRange.set('text', 'pin');
    outOfRange.set('placeLat', '999');
    outOfRange.set('placeLng', '8.5');
    const outOfRangeRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: outOfRange,
    });
    expect(outOfRangeRes.status).toBe(400);
    expect(await outOfRangeRes.json()).toEqual({ error: 'Place must be a latitude and longitude' });
  });

  it('returns 400 when a multipart coordinate is not a decimal', async () => {
    const badLat = new FormData();
    badLat.set('text', 'pin');
    badLat.set('placeLat', 'north');
    badLat.set('placeLng', '8.5');
    const badLatRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: badLat,
    });
    expect(badLatRes.status).toBe(400);
    expect(await badLatRes.json()).toEqual({ error: 'Place must be a latitude and longitude' });

    const badLng = new FormData();
    badLng.set('text', 'pin');
    badLng.set('placeLat', '47.3');
    badLng.set('placeLng', 'east');
    const badLngRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: badLng,
    });
    expect(badLngRes.status).toBe(400);
    expect(await badLngRes.json()).toEqual({ error: 'Place must be a latitude and longitude' });
  });

  it('omits place when multipart coordinates are blank', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', ' ');
    form.set('placeLng', ' ');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('place');
  });

  it('returns 400 when one multipart coordinate is blank', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', ' ');
    form.set('placeLng', '8.5');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Place must be a latitude and longitude' });
  });

  it('omits place when multipart placeLat and placeLng are empty', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', '');
    form.set('placeLng', '');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('place');
  });

  it('returns 400 when multipart placeLat is empty and placeLng is set', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', '');
    form.set('placeLng', '8.5');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Place must be a latitude and longitude' });
  });

  it('posts a multipart place pin without a placeLabel', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', '47.3');
    form.set('placeLng', '8.5');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { place?: { lat: number; lng: number; label: string | null } }).place,
    ).toEqual({ lat: 47.3, lng: 8.5, label: null, address: null });
  });

  it('maps an empty multipart placeLabel to null', async () => {
    const form = new FormData();
    form.set('text', 'pin');
    form.set('placeLat', '47.3');
    form.set('placeLng', '8.5');
    form.set('placeLabel', '');
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { place?: { label: string | null } }).place?.label).toBeNull();
  });

  it('rejects a multipart note with an invalid goalSats', async () => {
    for (const goal of ['nope', '0', '10000001'] as const) {
      const form = new FormData();
      form.set('text', 'ask');
      form.set('goalSats', goal);
      const res = await mount(await namedStore('Ada')).request('/messages', {
        method: 'POST',
        headers: AUTH,
        body: form,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Goal must be a positive whole-sat amount' });
    }
    const fileGoal = new FormData();
    fileGoal.set('text', 'ask');
    fileGoal.set('goalSats', new File([JPEG_BYTES], 'x.bin'));
    const fileRes = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: fileGoal,
    });
    expect(fileRes.status).toBe(400);
    expect(await fileRes.json()).toEqual({ error: 'Goal must be a positive whole-sat amount' });
  });

  it('ignores an empty poster part', async () => {
    const form = new FormData();
    form.set('text', 'hello');
    form.set('poster', new File([], 'p.jpg', { type: 'image/jpeg' }));
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { hasPhoto: boolean }).hasPhoto).toBe(false);
  });

  it('rejects a bad poster', async () => {
    const badPoster = new FormData();
    badPoster.set('text', 'x');
    badPoster.set(
      'poster',
      new File([new Uint8Array([1, 2, 3])], 'x.bin', { type: 'application/octet-stream' }),
    );
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: badPoster,
    });
    expect(res.status).toBe(400);
  });

  it('rejects multipart when the account has no name', async () => {
    const form = new FormData();
    form.set('text', 'clip');
    const store = await rulesStore({ name: null, nameSkippedAt: now() });
    const res = await mount(store).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'missing_requirements',
      missing: ['name', 'username', 'lightning-address'],
    });
  });

  it('returns 503 when video create throws', async () => {
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await mount(await namedStore('Ada'), throwingStore()).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(503);
  });

  it('returns 404 when no video is stored', async () => {
    const res = await mount(await namedStore('Ada')).request(
      '/messages/00000000-0000-4000-8000-000000000001/video.mp4',
    );
    expect(res.status).toBe(404);
  });

  it('ignores an empty video part and posts text', async () => {
    const form = new FormData();
    form.set('text', 'hello');
    form.set('video', new File([], 'empty.mp4', { type: 'video/mp4' }));
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { hasVideo: boolean }).hasVideo).toBe(false);
  });

  it('rejects a non-video multipart file', async () => {
    const form = new FormData();
    form.set('text', 'clip');
    form.set(
      'video',
      new File([new Uint8Array([1, 2, 3, 4])], 'x.bin', { type: 'application/octet-stream' }),
    );
    const res = await mount(await namedStore('Ada')).request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(400);
  });

  it('returns 503 when video GET cannot read the row', async () => {
    const res = await mount(await namedStore('Ada'), throwingStore()).request(
      '/messages/00000000-0000-4000-8000-000000000001/video.mp4',
    );
    expect(res.status).toBe(503);
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.video.failed')).toBe(true);
  });

  it('returns 416 for an unsatisfiable Range', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const app = mount(auth, store);
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    const size = mp4().byteLength;
    const ranged = await app.request(`/messages/${created.id}/video.mp4`, {
      headers: { Range: `bytes=${size}-` },
    });
    expect(ranged.status).toBe(416);
    expect(ranged.headers.get('Content-Range')).toBe(`bytes */${size}`);
    expect(ranged.headers.get('Accept-Ranges')).toBe('bytes');
    expect(ranged.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('returns 404 when the video file is missing without logging 503', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const app = mount(auth, store);
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    await removeForumVideo(created.id, 'video/mp4');
    warn.mockClear();
    const missing = await app.request(`/messages/${created.id}/video.mp4`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Video not found' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.video.failed')).toBe(false);
  });

  it('returns 404 for an empty video file without logging 503', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const app = mount(auth, store);
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    await writeFile(videoFilePath(resolveMediaDir(), created.id, 'video/mp4'), new Uint8Array());
    warn.mockClear();
    const empty = await app.request(`/messages/${created.id}/video.mp4`);
    expect(empty.status).toBe(404);
    expect(await empty.json()).toEqual({ error: 'Video not found' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.video.failed')).toBe(false);
  });

  it('returns 404 when remuxed video bytes are empty after a non-empty stat', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const app = mount(auth, store);
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    const videoMod = await import('@/lib/video');
    const spy = vi.spyOn(videoMod, 'readForumVideoBytes').mockResolvedValue(new Uint8Array());
    try {
      warn.mockClear();
      const emptyRemux = await app.request(`/messages/${created.id}/video.mp4`);
      expect(emptyRemux.status).toBe(404);
      expect(await emptyRemux.json()).toEqual({ error: 'Video not found' });
      expect(parsedEvents(warn).some((e) => e['event'] === 'messages.video.failed')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns 404 when the video path is not a file', async () => {
    const auth = await namedStore('Ada');
    const store = new InMemoryMessageStore();
    const app = mount(auth, store);
    const form = new FormData();
    form.set('text', 'clip');
    form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
    const res = await app.request('/messages', {
      method: 'POST',
      headers: AUTH,
      body: form,
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string };
    await removeForumVideo(created.id, 'video/mp4');
    await mkdir(videoFilePath(resolveMediaDir(), created.id, 'video/mp4'));
    warn.mockClear();
    const notFile = await app.request(`/messages/${created.id}/video.mp4`);
    expect(notFile.status).toBe(404);
    expect(await notFile.json()).toEqual({ error: 'Video not found' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.video.failed')).toBe(false);
  });

  it('returns 503 when video file stat fails for a non-ENOENT reason', async () => {
    const prev = process.env['MEDIA_DIR'];
    const dir = join(tmpdir(), `21gifts-video-eacces-${Date.now()}`);
    process.env['MEDIA_DIR'] = dir;
    try {
      const auth = await namedStore('Ada');
      const store = new InMemoryMessageStore();
      const app = mount(auth, store);
      const form = new FormData();
      form.set('text', 'clip');
      form.set('video', new File([mp4()], 'clip.mp4', { type: 'video/mp4' }));
      const res = await app.request('/messages', {
        method: 'POST',
        headers: AUTH,
        body: form,
      });
      expect(res.status).toBe(200);
      const created = (await res.json()) as { id: string };
      await chmod(dir, 0o000);
      warn.mockClear();
      try {
        const denied = await app.request(`/messages/${created.id}/video.mp4`);
        expect(denied.status).toBe(503);
        expect(await denied.json()).toEqual({ error: 'Messages are unavailable' });
        expect(parsedEvents(warn).some((e) => e['event'] === 'messages.video.failed')).toBe(true);
      } finally {
        await chmod(dir, 0o755);
      }
    } finally {
      if (prev === undefined) {
        delete process.env['MEDIA_DIR'];
      } else {
        process.env['MEDIA_DIR'] = prev;
      }
    }
  });
});

describe('DELETE /messages/:id', () => {
  const NOTE_ID = '11111111-1111-4111-8111-111111111111';

  async function staffStore(
    role: 'founder' | 'moderator',
  ): Promise<{ auth: InMemoryAuthStore; messages: InMemoryMessageStore }> {
    const auth = await namedStore('Ada');
    const account = await auth.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...account, role });
    const messages = new InMemoryMessageStore();
    await messages.create(
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    return { auth, messages };
  }

  it('returns 401 without a bearer', async () => {
    const res = await mount(new InMemoryAuthStore()).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 for basis including the author', async () => {
    const auth = await namedStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: NOTE_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'mine',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('returns 403 for verified', async () => {
    const auth = await namedStore('Ada');
    const account = await auth.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...account, role: 'verified' });
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: NOTE_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'mine',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(403);
  });

  it('returns 403 for a director (Moderators group member without moderator rights)', async () => {
    const auth = await namedStore('Ada');
    const account = await auth.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...account, role: 'director' });
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: NOTE_ID,
      accountId: 'other',
      name: 'Bob',
      text: 'not mine',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect((await messages.getById(NOTE_ID))?.deletedAt ?? null).toBeNull();
    const hidden = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(hidden.status).toBe(403);
  });

  it('returns 404 for a non-uuid id', async () => {
    const { auth, messages } = await staffStore('founder');
    const res = await mount(auth, messages).request('/messages/not-a-uuid', {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 when the note is missing', async () => {
    const { auth } = await staffStore('founder');
    const res = await mount(auth, new InMemoryMessageStore()).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(404);
  });

  it('returns 404 without side effects when marking the note loses a race', async () => {
    const { auth } = await staffStore('founder');
    const targetId = '77777777-7777-4777-8777-777777777777';
    const base = new InMemoryMessageStore();
    await base.create({
      id: targetId,
      accountId: null,
      name: 'External',
      text: 'raced deletion',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      authorPubkey: '77'.repeat(32),
    });
    const markDeleted = vi.fn<MessageStore['markDeleted']>(async () => false);
    const blockPubkeyAndHideRows = vi.fn<MessageStore['blockPubkeyAndHideRows']>(async () => 0);
    const messages = throwingStore({
      getById: (id) => base.getById(id),
      markDeleted,
      blockPubkeyAndHideRows,
    });
    warn.mockClear();

    const res = await mount(auth, messages).request(`/messages/${targetId}`, {
      method: 'DELETE',
      headers: AUTH,
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(markDeleted).toHaveBeenCalledTimes(1);
    expect(blockPubkeyAndHideRows).toHaveBeenCalledTimes(0);
    const events = parsedEvents(warn);
    expect(events.some((event) => event['event'] === 'messages.external.blocked')).toBe(false);
    expect(events.some((event) => event['event'] === 'messages.deleted')).toBe(false);
  });

  it('returns 204 for founder and logs messages.deleted without text', async () => {
    const { auth, messages } = await staffStore('founder');
    warn.mockClear();
    const res = await mount(auth, messages).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    const events = parsedEvents(warn);
    const deleted = events.find((e) => e['event'] === 'messages.deleted');
    expect(deleted).toMatchObject({
      messageId: NOTE_ID,
      accountId: 'acc',
      role: 'founder',
    });
    expect(JSON.stringify(deleted)).not.toContain('hide me');
    const row = await messages.getById(NOTE_ID);
    expect(row?.deletedAt).not.toBeNull();
    expect(await messages.getPhoto(NOTE_ID)).not.toBeNull();
  });

  it('returns 204 for moderator', async () => {
    const { auth, messages } = await staffStore('moderator');
    const res = await mount(auth, messages).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
  });

  it('deletes a credit whose only share is fully settled by parts', async () => {
    const { auth, messages } = await staffStore('founder');
    const creditId = '22222222-2222-4222-8222-222222222222';
    await messages.create({
      id: creditId,
      accountId: 'acc',
      name: 'Ada',
      text: 'settled credit',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 10,
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: new Date('2099-01-01T00:00:00.000Z'),
    });
    await messages.recordZapReceipt('credit-gift', creditId, 10, null);
    await messages.updateZapReceiptGift('credit-gift', { payerAccountId: 'giver' });
    await messages.markRepaymentPartPaid({
      messageId: creditId,
      dayIndex: 0,
      recipientAccountId: 'giver',
      partIndex: 0,
      units: 10n,
      sats: 10,
      shareUnits: 10n,
      paidAt: new Date(now()),
    });

    const response = await mount(auth, messages).request(`/messages/${creditId}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(response.status).toBe(204);
  });

  it('deletes an early-closed fiat credit whose frozen schedule has no positive units', async () => {
    const { auth, messages } = await staffStore('founder');
    for (const [creditId, goalAmount] of [
      ['24242424-2424-4242-8242-242424242424', '1.00'],
      ['25252525-2525-4252-8252-252525252525', null],
    ] as const) {
      await messages.create({
        id: creditId,
        accountId: 'acc',
        name: 'Ada',
        text: 'debt-free fiat credit',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        goalSats: 100,
        goalCurrency: 'USD',
        goalAmount,
        goalRepayable: true,
        goalTermDays: 1,
        goalFundedAt: null,
      });
      await messages.recordZapReceipt(`unassigned-fiat-gift-${creditId}`, creditId, 10, null);
      await messages.closeCredit(creditId, new Date('2099-01-01T00:00:00.000Z'));

      expect((await messages.getById(creditId))?.goalDebtFrozen).toBe(true);
      const response = await mount(auth, messages).request(`/messages/${creditId}`, {
        method: 'DELETE',
        headers: AUTH,
      });

      expect(response.status).toBe(204);
    }
  });

  it('keeps an early-closed fiat credit open only for its positive frozen remainder', async () => {
    const { auth, messages } = await staffStore('founder');
    const creditId = '26262626-2626-4262-8262-262626262626';
    await messages.create({
      id: creditId,
      accountId: 'acc',
      name: 'Ada',
      text: 'frozen fiat remainder',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 100,
      goalCurrency: 'USD',
      // Above the 1.00 collected, so the credit is still collecting when it closes.
      goalAmount: '2.00',
      goalRepayable: true,
      goalTermDays: 1,
      goalFundedAt: null,
    });
    await messages.recordZapReceipt('priced-fiat-gift', creditId, 10, {
      usd: '1.00',
      chf: null,
      eur: null,
      php: null,
    });
    await messages.updateZapReceiptGift('priced-fiat-gift', { payerAccountId: 'giver' });
    await messages.closeCredit(creditId, new Date('2099-01-01T00:00:00.000Z'));

    const open = await mount(auth, messages).request(`/messages/${creditId}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(open.status).toBe(409);

    await messages.markRepaymentPartPaid({
      messageId: creditId,
      dayIndex: 0,
      recipientAccountId: 'giver',
      partIndex: 0,
      units: 100n,
      sats: 10,
      shareUnits: 100n,
      paidAt: new Date(now()),
    });
    const settled = await mount(auth, messages).request(`/messages/${creditId}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(settled.status).toBe(204);
  });

  it('uses the payer as the recorded author of a closed external credit invoice', async () => {
    const { auth, messages } = await staffStore('founder');
    const creditId = '23232323-2323-4232-8232-232323232323';
    await messages.create({
      id: creditId,
      accountId: null,
      name: 'External',
      text: 'closed external credit',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 10,
      goalRepayable: true,
      goalTermDays: 1,
      goalClosedAt: new Date(now()),
      authorPubkey: '23'.repeat(32),
    });
    const response = await mount(auth, messages).request(`/messages/${creditId}/invoice`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 1 }),
    });
    expect(response.status).toBe(409);
    expect((await messages.listInvoiceAttempts(1))[0]).toMatchObject({
      result: 'credit_closed',
      authorAccountId: 'acc',
    });
  });

  it('returns 204 when already tagged', async () => {
    const { auth, messages } = await staffStore('founder');
    expect(await messages.markDeleted(NOTE_ID, new Date(now() - 1_000), 'acc')).toBe(true);
    const first = await messages.getById(NOTE_ID);
    const res = await mount(auth, messages).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    const again = await messages.getById(NOTE_ID);
    expect(again?.deletedAt?.getTime()).toBe(first?.deletedAt?.getTime());
  });

  it('blocks an external author and hides every live row by that pubkey', async () => {
    const { auth, messages } = await staffStore('founder');
    const pubkey = 'ab'.repeat(32);
    const targetId = '33333333-3333-4333-8333-333333333333';
    const siblingId = '44444444-4444-4444-8444-444444444444';
    const otherId = '55555555-5555-4555-8555-555555555555';
    for (const [id, authorPubkey] of [
      [targetId, pubkey],
      [siblingId, pubkey],
      [otherId, 'cd'.repeat(32)],
    ] as const) {
      await messages.create({
        id,
        accountId: null,
        name: 'External',
        text: id,
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        authorPubkey,
      });
    }
    warn.mockClear();
    const res = await mount(auth, messages).request(`/messages/${targetId}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(await messages.listBlockedPubkeys()).toEqual([pubkey]);
    expect((await messages.getById(targetId))?.deletedAt).not.toBeNull();
    expect((await messages.getById(siblingId))?.deletedAt).not.toBeNull();
    expect((await messages.getById(otherId))?.deletedAt).toBeNull();
    const blocked = parsedEvents(warn).find(
      (event) => event['event'] === 'messages.external.blocked',
    );
    expect(blocked).toMatchObject({ messageId: targetId, hidden: 2 });
    expect(blocked).not.toHaveProperty('pubkey');
  });

  it('does not block an external child when staff hide its member parent', async () => {
    const { auth, messages } = await staffStore('founder');
    await messages.create({
      id: '66666666-6666-4666-8666-666666666666',
      accountId: null,
      name: 'External',
      text: 'child',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: NOTE_ID,
      authorPubkey: 'ef'.repeat(32),
    });
    const res = await mount(auth, messages).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(await messages.listBlockedPubkeys()).toEqual([]);
  });

  it('returns 503 and logs messages.delete.failed when markDeleted throws', async () => {
    const { auth } = await staffStore('founder');
    warn.mockClear();
    const res = await mount(auth, throwingStore()).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.delete.failed')).toBe(true);
  });

  it('hides the note from public reads, list, invoice, and inReplyTo', async () => {
    const { auth, messages } = await staffStore('founder');
    const closedHiddenId = '33333333-3333-4333-8333-333333333333';
    await messages.create({
      id: closedHiddenId,
      accountId: 'acc',
      name: 'Ada',
      text: 'closed hidden credit',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 10,
      goalRepayable: true,
      goalTermDays: 1,
      goalClosedAt: new Date(now()),
    });
    expect(await messages.markDeleted(closedHiddenId, new Date(now()), 'acc')).toBe(true);
    const mp4Bytes = new Uint8Array(32);
    mp4Bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const videoId = '22222222-2222-4222-8222-222222222222';
    await messages.create(
      {
        id: videoId,
        accountId: 'acc',
        name: 'Ada',
        text: 'clip',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      },
      undefined,
      { contentType: 'video/mp4', bytes: mp4Bytes },
    );
    const app = mount(auth, messages);
    const live = await app.request(`/messages/${NOTE_ID}`);
    expect(live.status).toBe(200);
    const liveBody = (await live.json()) as Record<string, unknown>;
    expect(liveBody).not.toHaveProperty('deletedAt');
    expect(liveBody).not.toHaveProperty('deletedBy');

    expect(
      (await app.request(`/messages/${NOTE_ID}`, { method: 'DELETE', headers: AUTH })).status,
    ).toBe(204);
    expect((await app.request(`/messages/${NOTE_ID}`)).status).toBe(404);
    expect((await app.request(`/messages/${NOTE_ID}/photo`)).status).toBe(404);
    expect((await app.request(`/messages/${NOTE_ID}/replies`)).status).toBe(404);
    expect((await app.request(`/messages/${NOTE_ID}/replies`, { headers: AUTH })).status).toBe(200);
    const list = await app.request('/messages', { headers: AUTH });
    expect(list.status).toBe(200);
    expect(
      ((await list.json()) as { messages: Array<{ id: string }> }).messages.map((row) => row.id),
    ).not.toContain(NOTE_ID);

    expect(
      (
        await app.request(`/messages/${NOTE_ID}/invoice`, {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ sats: 21 }),
        })
      ).status,
    ).toBe(404);
    const closedHiddenInvoice = await app.request(`/messages/${closedHiddenId}/invoice`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
    expect(closedHiddenInvoice.status).toBe(404);
    expect(await closedHiddenInvoice.json()).toEqual({ error: 'Not found' });
    expect(
      (await messages.listInvoiceAttempts(2)).find((row) => row.messageId === closedHiddenId),
    ).toMatchObject({
      messageId: closedHiddenId,
      result: 'not_found',
    });
    expect(
      (
        await app.request('/messages', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'reply', inReplyTo: NOTE_ID }),
        })
      ).status,
    ).toBe(404);

    expect(
      (await app.request(`/messages/${videoId}`, { method: 'DELETE', headers: AUTH })).status,
    ).toBe(204);
    expect((await app.request(`/messages/${videoId}/video.mp4`)).status).toBe(404);
    const staffVideo = await app.request(`/messages/${videoId}/video.mp4`, { headers: AUTH });
    expect(staffVideo.status).toBe(200);
    expect(staffVideo.headers.get('Cache-Control')).toBe('private, no-store');
    expect(staffVideo.headers.get('Vary')).toBe('Authorization');
    expect(await messages.getById(videoId)).toBeDefined();
  });

  it('publishes NIP-09 for the target and a child author, skips gift-only, still 204 on purge failure', async () => {
    const kek = parseNostrKek('ef'.repeat(32));
    const auth = await namedStore('Ada');
    const founder = await auth.getAccount('acc');
    expect(founder).toBeDefined();
    if (founder === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...founder, role: 'founder' });
    const messages = new InMemoryMessageStore();
    await ensureAccountNostrKey(auth, 'acc', kek);
    await auth.createAccount({
      id: 'child',
      linkingKey: null,
      role: 'verified',
      name: 'Bea',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: 1,
      rulesAgreedAt: null,
    });
    await ensureAccountNostrKey(auth, 'child', kek);
    await messages.create(
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: true,
        ...unsignedNostrDefaults(),
        eventId: 'aa'.repeat(32),
        nostrPublishState: 'published',
      },
      { contentType: 'image/jpeg', bytes: JPEG_BYTES },
    );
    await messages.create({
      id: '33333333-3333-4333-8333-333333333333',
      accountId: 'child',
      name: 'Bea',
      text: 'reply',
      createdAt: new Date(now() + 1),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: NOTE_ID,
      eventId: 'bb'.repeat(32),
      nostrPublishState: 'published',
    });
    await messages.create({
      id: '44444444-4444-4444-8444-444444444444',
      accountId: 'child',
      name: 'Bea',
      text: '',
      createdAt: new Date(now() + 2),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: NOTE_ID,
      eventId: null,
      nostrPublishState: 'skipped',
    });
    const publisher = new RecordingPublisher();
    const parentPub = await auth.getNostrPublicKey('acc');
    const childPub = await auth.getNostrPublicKey('child');
    const app = mount(auth, messages, {
      nostrKek: kek,
      nostrPublisher: publisher,
      env: {
        PUBLIC_BASE_URL: 'https://21.gifts',
        CLOUDFLARE_ZONE_ID: 'zone',
        CLOUDFLARE_API_TOKEN: 'secret-token',
      },
      fetchImpl: async () => new Response('nope', { status: 500 }),
    });
    warn.mockClear();
    const res = await app.request(`/messages/${NOTE_ID}`, { method: 'DELETE', headers: AUTH });
    expect(res.status).toBe(204);
    expect(publisher.calls).toHaveLength(2);
    expect(publisher.calls[0]?.event['kind']).toBe(5);
    expect(publisher.calls[0]?.event['pubkey']).toBe(parentPub);
    expect((publisher.calls[0]?.event['tags'] as string[][])[0]).toEqual(['e', 'aa'.repeat(32)]);
    expect(publisher.calls[1]?.event['pubkey']).toBe(childPub);
    expect((publisher.calls[1]?.event['tags'] as string[][])[0]).toEqual(['e', 'bb'.repeat(32)]);
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.delete.purge_failed')).toBe(
      true,
    );
    expect(JSON.stringify(parsedEvents(warn))).not.toContain('secret-token');
  });

  it('still returns 204 and logs messages.delete.retract_failed when retract throws', async () => {
    const kek = parseNostrKek('ef'.repeat(32));
    const auth = await namedStore('Ada');
    const founder = await auth.getAccount('acc');
    expect(founder).toBeDefined();
    if (founder === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...founder, role: 'founder' });
    await ensureAccountNostrKey(auth, 'acc', kek);
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: NOTE_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'hide me',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'aa'.repeat(32),
      nostrPublishState: 'published',
    });
    const store = throwingStore({
      markDeleted: (id, at, by) => messages.markDeleted(id, at, by),
      getById: (id) => messages.getById(id),
      listDirectChildren: async () => {
        throw new Error('children boom');
      },
    });
    const app = mount(auth, store, {
      nostrKek: kek,
      nostrPublisher: new RecordingPublisher(),
      env: {},
    });
    warn.mockClear();
    expect(
      (await app.request(`/messages/${NOTE_ID}`, { method: 'DELETE', headers: AUTH })).status,
    ).toBe(204);
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.delete.retract_failed')).toBe(
      true,
    );
  });

  it('retries NIP-09 on an already-tagged note', async () => {
    const kek = parseNostrKek('ef'.repeat(32));
    const auth = await namedStore('Ada');
    const founder = await auth.getAccount('acc');
    expect(founder).toBeDefined();
    if (founder === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...founder, role: 'founder' });
    const messages = new InMemoryMessageStore();
    await ensureAccountNostrKey(auth, 'acc', kek);
    await messages.create({
      id: NOTE_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'hide me',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'aa'.repeat(32),
      nostrPublishState: 'published',
    });
    expect(await messages.markDeleted(NOTE_ID, new Date(now() - 1_000), 'acc')).toBe(true);
    const publisher = new RecordingPublisher();
    const app = mount(auth, messages, { nostrKek: kek, nostrPublisher: publisher });
    expect(
      (await app.request(`/messages/${NOTE_ID}`, { method: 'DELETE', headers: AUTH })).status,
    ).toBe(204);
    expect(publisher.calls).toHaveLength(1);
    expect(publisher.calls[0]?.event['kind']).toBe(5);
  });

  it('retracts notifications whose parentId or replyId is the note or a stamped child', async () => {
    const childId = '33333333-3333-4333-8333-333333333333';
    const keepId = '44444444-4444-4444-8444-444444444444';
    const { auth, messages } = await staffStore('founder');
    await messages.create({
      id: childId,
      accountId: 'acc',
      name: 'Ada',
      text: 'child',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: NOTE_ID,
    });
    const notificationStore = new InMemoryNotificationStore([
      {
        id: 'n-parent',
        recipientAccountId: 'acc',
        actorAccountId: 'acc',
        type: 'forum_reply',
        parentId: NOTE_ID,
        replyId: keepId,
        name: 'Ada',
        text: 'about parent',
        createdAt: new Date(now()),
        readAt: null,
      },
      {
        id: 'n-reply',
        recipientAccountId: 'acc',
        actorAccountId: 'acc',
        type: 'forum_post',
        parentId: keepId,
        replyId: NOTE_ID,
        name: 'Ada',
        text: 'about note as reply',
        createdAt: new Date(now()),
        readAt: null,
      },
      {
        id: 'n-child',
        recipientAccountId: 'acc',
        actorAccountId: 'acc',
        type: 'zap',
        parentId: childId,
        replyId: childId,
        name: 'Ada',
        text: '21',
        createdAt: new Date(now()),
        readAt: null,
      },
      {
        id: 'n-keep',
        recipientAccountId: 'acc',
        actorAccountId: 'acc',
        type: 'forum_reply',
        parentId: keepId,
        replyId: keepId,
        name: 'Ada',
        text: 'unrelated',
        createdAt: new Date(now()),
        readAt: null,
      },
    ]);
    const res = await mount(auth, messages, { notificationStore }).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    const listed = await notificationStore.listByRecipient('acc', 10);
    expect(listed.map((row) => row.id)).toEqual(['n-keep']);
    expect(await notificationStore.getByIdForRecipient('n-parent', 'acc')).toBeUndefined();
    expect(await notificationStore.getByIdForRecipient('n-reply', 'acc')).toBeUndefined();
    expect(await notificationStore.getByIdForRecipient('n-child', 'acc')).toBeUndefined();
  });

  it('returns 204 and logs when deleteByMessageIds throws', async () => {
    const { auth, messages } = await staffStore('founder');
    const notificationStore = new InMemoryNotificationStore([
      {
        id: 'n-throw',
        recipientAccountId: 'acc',
        actorAccountId: 'acc',
        type: 'forum_reply',
        parentId: NOTE_ID,
        replyId: NOTE_ID,
        name: 'Ada',
        text: 'child',
        createdAt: new Date(now()),
        readAt: null,
      },
    ]);
    notificationStore.deleteByMessageIds = async (): Promise<number> => {
      throw new Error('boom');
    };
    warn.mockClear();
    const res = await mount(auth, messages, { notificationStore }).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(
      parsedEvents(warn).some((e) => e['event'] === 'messages.delete.notifications_failed'),
    ).toBe(true);
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.delete.failed')).toBe(false);
    const row = await messages.getById(NOTE_ID);
    expect(row?.deletedAt).not.toBeNull();
  });

  it('returns 204 and logs when listChildIds throws after markDeleted', async () => {
    const { auth, messages } = await staffStore('founder');
    warn.mockClear();
    const store = throwingStore({
      markDeleted: (id, at, byAccountId) => messages.markDeleted(id, at, byAccountId),
      getById: (id) => messages.getById(id),
    });
    const res = await mount(auth, store).request(`/messages/${NOTE_ID}`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(
      parsedEvents(warn).some((e) => e['event'] === 'messages.delete.notifications_failed'),
    ).toBe(true);
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.delete.failed')).toBe(false);
    const row = await messages.getById(NOTE_ID);
    expect(row?.deletedAt).not.toBeNull();
  });
});

describe('GET /messages/hidden', () => {
  const NOTE_ID = '11111111-1111-4111-8111-111111111111';
  const OTHER_ID = '22222222-2222-4222-8222-222222222222';
  const HIDDEN_AT = new Date(now());

  async function staffAuth(role: 'founder' | 'moderator'): Promise<InMemoryAuthStore> {
    const auth = await namedStore('Ada');
    const account = await auth.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...account, role });
    return auth;
  }

  it('returns 401 without a bearer', async () => {
    const res = await mount(new InMemoryAuthStore()).request('/messages/hidden');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 for basis including the author', async () => {
    const auth = await namedStore('Ada');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'mine',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('returns 403 for verified', async () => {
    const auth = await namedStore('Ada');
    const account = await auth.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...account, role: 'verified' });
    const res = await mount(auth, new InMemoryMessageStore()).request('/messages/hidden', {
      headers: AUTH,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('returns 200 for founder with serialized hidden rows', async () => {
    const auth = await staffAuth('founder');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      messages: [
        {
          id: NOTE_ID,
          name: 'Ada',
          text: 'hide me',
          createdAt: new Date(now()).toISOString(),
          sats: 0,
          amountUsd: null,
          amountChf: null,
          amountEur: null,
          amountPhp: null,
          hasPhoto: false,
          photoCount: 0,
          photoTakenAts: [],
          hasVideo: false,
          videoContentType: null,
          parentId: null,
          deletedAt: HIDDEN_AT.toISOString(),
          deletedBy: { id: 'acc', name: 'Ada', role: 'founder' },
          accountId: 'acc',
        },
      ],
    });
  });

  it('marks hidden external Nostr rows and omits via from member rows', async () => {
    const auth = await staffAuth('founder');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hidden member',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        authorPubkey: 'ab'.repeat(32),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
      {
        id: OTHER_ID,
        accountId: null,
        name: 'External',
        text: 'hidden external',
        createdAt: new Date(now() - 1),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        authorPubkey: 'cd'.repeat(32),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ text: string; via?: 'nostr' }>;
    };
    expect(body.messages).toHaveLength(2);
    const member = body.messages.find((row) => row.text === 'hidden member');
    const external = body.messages.find((row) => row.text === 'hidden external');
    expect(member).toBeDefined();
    expect(member).not.toHaveProperty('via');
    expect(external).toHaveProperty('via', 'nostr');
    expect(external).not.toHaveProperty('authorPubkey');
  });

  it('returns 200 for moderator', async () => {
    const auth = await staffAuth('moderator');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; deletedBy: { role: string } }>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.id).toBe(NOTE_ID);
    expect(body.messages[0]?.deletedBy.role).toBe('moderator');
  });

  it('returns an empty list', async () => {
    const res = await mount(await staffAuth('founder')).request('/messages/hidden', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
  });

  it('lists newest-hidden first and omits live rows', async () => {
    const earlier = new Date(now() - 1_000);
    const auth = await staffAuth('founder');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'live',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      },
      {
        id: OTHER_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'older hidden',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: earlier,
        deletedBy: 'acc',
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        accountId: 'acc',
        name: 'Ada',
        text: 'newer hidden',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ id: string }> };
    expect(body.messages.map((row) => row.id)).toEqual([
      '33333333-3333-4333-8333-333333333333',
      OTHER_ID,
    ]);
  });

  it('resolves a found deleter', async () => {
    const auth = await staffAuth('founder');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    const body = (await res.json()) as {
      messages: Array<{ deletedBy: { id: string; name: string; role: string } }>;
    };
    expect(body.messages[0]?.deletedBy).toEqual({ id: 'acc', name: 'Ada', role: 'founder' });
  });

  it('keeps a missing deleter id with null name and role', async () => {
    const auth = await staffAuth('founder');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'gone-staff',
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{
        deletedBy: { id: string | null; name: string | null; role: string | null };
      }>;
    };
    expect(body.messages[0]?.deletedBy).toEqual({ id: 'gone-staff', name: null, role: null });
  });

  it('emits null deletedBy when the row has no deleter', async () => {
    const auth = await staffAuth('founder');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: null,
      },
    ]);
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{
        deletedBy: { id: string | null; name: string | null; role: string | null };
      }>;
    };
    expect(body.messages[0]?.deletedBy).toEqual({ id: null, name: null, role: null });
  });

  it('returns 503 and logs messages.hidden.list_failed when listHidden throws', async () => {
    const auth = await staffAuth('founder');
    warn.mockClear();
    const res = await mount(auth, throwingStore()).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.hidden.list_failed')).toBe(true);
  });

  it('returns 503 and logs messages.hidden.list_failed when getAccount throws', async () => {
    const auth = await staffAuth('founder');
    const original = auth.getAccount.bind(auth);
    vi.spyOn(auth, 'getAccount').mockImplementation(async (id: string) => {
      if (id === 'gone-staff') {
        throw new Error('store down');
      }
      return original(id);
    });
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'gone-staff',
      },
    ]);
    warn.mockClear();
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.hidden.list_failed')).toBe(true);
  });

  it('logs messages.hidden.listed with count only', async () => {
    const auth = await staffAuth('founder');
    const messages = new InMemoryMessageStore([
      {
        id: NOTE_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'hide me',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        deletedAt: HIDDEN_AT,
        deletedBy: 'acc',
      },
    ]);
    warn.mockClear();
    const res = await mount(auth, messages).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    const listed = parsedEvents(warn).find((e) => e['event'] === 'messages.hidden.listed');
    expect(listed).toMatchObject({ event: 'messages.hidden.listed', count: 1 });
    expect(listed).not.toHaveProperty('messageId');
    expect(listed).not.toHaveProperty('text');
    expect(JSON.stringify(listed)).not.toContain('hide me');
    expect(JSON.stringify(listed)).not.toContain(NOTE_ID);
  });

  it('does not require forum.read', async () => {
    const auth = await seededStore();
    const account = await auth.getAccount('acc');
    expect(account).toBeDefined();
    if (account === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...account, role: 'founder' });
    const gated = await mount(auth).request('/messages', { headers: AUTH });
    expect(gated.status).toBe(409);
    const res = await mount(auth).request('/messages/hidden', { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
  });

  describe('currency ask', () => {
    const spot = {
      asOf: '2026-08-28T12:00:00.000Z',
      source: 'test',
      rates: {
        USD: '50000.00',
        CHF: '45000.00',
        EUR: '46000.00',
        PHP: '2800000.00',
      },
    };

    function askSpot(quote: FxSpotQuote | null): {
      fxSpot: { latest(): Promise<FxSpotQuote | null> };
    } {
      return {
        fxSpot: {
          latest: async () => quote,
        },
      };
    }

    async function post(
      body: unknown,
      routeDeps: Partial<MessagesRouteDeps> = {},
      messageStore = new InMemoryMessageStore(),
    ) {
      const res = await mount(await namedStore('Ada'), messageStore, routeDeps).request(
        '/messages',
        {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      return { res, messageStore, json: (await res.json()) as Record<string, unknown> };
    }

    it('stores legacy goalSats and does not read the spot', async () => {
      let called = false;
      const { res, json, messageStore } = await post(
        { text: 'ask', goalSats: 21000 },
        {
          fxSpot: {
            latest: async () => {
              called = true;
              throw new Error('down');
            },
          },
        },
      );
      expect(called).toBe(false);
      expect(res.status).toBe(200);
      expect(json['goalSats']).toBe(21000);
      expect(json).not.toHaveProperty('goalCurrency');
      const stored = (await messageStore.listLatest(10))[0];
      expect(stored?.goalSats).toBe(21000);
      expect(stored?.goalCurrency).toBeNull();
      expect(stored?.goalAmount).toBeNull();
    });

    it('freezes a BTC ask without a day and with an injected day', async () => {
      const bare = await post({ text: 'btc', goalCurrency: 'BTC', goalAmount: '10.0' });
      expect(bare.res.status).toBe(200);
      expect(bare.json['goalSats']).toBe(10);
      expect(bare.json['goalCurrency']).toBe('BTC');
      expect(bare.json['goalAmount']).toBe('10');
      expect(bare.json['goalAmountUsd']).toBeNull();
      expect(bare.json).toHaveProperty('goalAmountPhp');
      const priced = await post(
        { text: 'btc-day', goalCurrency: 'BTC', goalAmount: '10' },
        askSpot(spot),
      );
      expect(priced.res.status).toBe(200);
      expect(priced.json['goalAmountUsd']).toBe('0.01');
    });

    it('freezes a fiat ask from the spot and keeps the typed amount', async () => {
      const { res, json } = await post(
        { text: 'usd', goalCurrency: 'USD', goalAmount: '1,5' },
        askSpot(spot),
      );
      expect(res.status).toBe(200);
      expect(json['goalAmount']).toBe('1.5');
      expect(json['goalSats']).toBe(3000);
      expect(json['goalAmountUsd']).toBe('1.50');
      expect(json['goalAmountChf']).toBe('1.35');
      expect(json['goalAmountEur']).toBe('1.38');
      expect(json['goalAmountPhp']).toBe('84.00');
      const php = await post({ text: 'php', goalCurrency: 'PHP', goalAmount: '56' }, askSpot(spot));
      expect(php.res.status).toBe(200);
      expect(php.json['goalCurrency']).toBe('PHP');
      expect(php.json['goalAmount']).toBe('56');
      const kept = await post(
        { text: 'kept', goalCurrency: 'USD', goalAmount: '5.00' },
        askSpot(spot),
      );
      expect(kept.res.status).toBe(200);
      expect(kept.json['goalAmount']).toBe('5.00');
      expect(kept.json['goalAmountUsd']).toBe('5.00');
      expect(kept.json['goalSats']).toBe(10000);
      expect(kept.json['goalAmountChf']).toBe('4.50');
    });

    it('stores goalRepayable true on a currency ask', async () => {
      const { res, json } = await post(
        {
          text: 'usd',
          goalCurrency: 'USD',
          goalAmount: '1',
          goalRepayable: true,
          goalTermDays: 30,
        },
        askSpot(spot),
      );
      expect(res.status).toBe(200);
      expect(json['goalRepayable']).toBe(true);
      expect(json['goalTermDays']).toBe(30);
    });

    it('rejects a fiat ask when the day is missing, unusable, or out of range', async () => {
      const omitted = await post({ text: 'usd', goalCurrency: 'USD', goalAmount: '1' });
      expect(omitted.res.status).toBe(400);
      expect(omitted.json).toEqual({ error: 'Ask amount is unavailable' });
      const empty = await post(
        { text: 'usd', goalCurrency: 'CHF', goalAmount: '1' },
        askSpot(null),
      );
      expect(empty.res.status).toBe(400);
      expect(empty.json).toEqual({ error: 'Ask amount is unavailable' });
      const huge = await post(
        { text: 'usd', goalCurrency: 'USD', goalAmount: '100000000' },
        askSpot({ ...spot, rates: { ...spot.rates, USD: '1.00' } }),
      );
      expect(huge.res.status).toBe(400);
      expect(huge.json).toEqual({ error: 'Ask amount is unavailable' });
    });

    it('rejects both styles, half a pair, a bad amount, and a non-string amount', async () => {
      const both = await post({ text: 'x', goalSats: 21, goalCurrency: 'USD', goalAmount: '1' });
      expect(both.res.status).toBe(400);
      expect(both.json).toEqual({
        error: 'Send either goalSats or both goalCurrency and goalAmount',
      });
      const half = await post({ text: 'x', goalCurrency: 'USD' });
      expect(half.json).toEqual({
        error: 'Send either goalSats or both goalCurrency and goalAmount',
      });
      const grammar = await post({ text: 'x', goalCurrency: 'BTC', goalAmount: '1e2' });
      expect(grammar.json).toEqual({
        error: 'Send either goalSats or both goalCurrency and goalAmount',
      });
      const fractionalBtc = await post({ text: 'x', goalCurrency: 'BTC', goalAmount: '1.5' });
      expect(fractionalBtc.res.status).toBe(400);
      expect(fractionalBtc.json).toEqual({ error: 'Goal must be a positive whole-sat amount' });
      const numberAmount = await post({ text: 'x', goalCurrency: 'USD', goalAmount: 1 });
      expect(numberAmount.json).toEqual({
        error: 'Send either goalSats or both goalCurrency and goalAmount',
      });
    });

    it('rejects a reply that sends a currency ask', async () => {
      const messageStore = new InMemoryMessageStore();
      const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      await messageStore.create({
        id: parentId,
        accountId: 'acc',
        name: 'Ada',
        text: 'parent',
        createdAt: new Date(now()),
        hasPhoto: false,
        hasVideo: false,
        videoContentType: null,
        ...unsignedNostrDefaults(),
      });
      let called = false;
      const res = await mount(await namedStore('Ada'), messageStore, {
        fxSpot: {
          latest: async () => {
            called = true;
            return spot;
          },
        },
      }).request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'child',
          inReplyTo: parentId,
          goalCurrency: 'USD',
          goalAmount: '1',
        }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'A reply cannot ask for a goal' });
      expect(called).toBe(false);
    });

    it('stores a BTC ask when the spot read throws', async () => {
      const { res, json } = await post(
        { text: 'btc', goalCurrency: 'BTC', goalAmount: '10' },
        {
          fxSpot: {
            latest: async () => {
              throw new Error('fx.rate.missing');
            },
          },
        },
      );
      expect(res.status).toBe(200);
      expect(json['goalSats']).toBe(10);
      expect(json['goalCurrency']).toBe('BTC');
      expect(json['goalAmount']).toBe('10');
      expect(json['goalAmountUsd']).toBeNull();
    });

    it('returns 503 when the spot read throws', async () => {
      const { res, json } = await post(
        { text: 'usd', goalCurrency: 'USD', goalAmount: '1' },
        {
          fxSpot: {
            latest: async () => {
              throw new Error('fx down');
            },
          },
        },
      );
      expect(res.status).toBe(503);
      expect(json).toEqual({ error: 'Messages are unavailable' });
    });

    it('rounds a typed franc or euro past two decimals half-up', async () => {
      const chf = await post(
        { text: 'chf', goalCurrency: 'CHF', goalAmount: '1.235' },
        askSpot(spot),
      );
      expect(chf.res.status).toBe(200);
      expect(chf.json['goalAmount']).toBe('1.235');
      expect(chf.json['goalAmountChf']).toBe('1.24');
      expect(chf.json['goalSats']).toBe(2744);
      const eur = await post(
        { text: 'eur', goalCurrency: 'EUR', goalAmount: '1.234' },
        askSpot(spot),
      );
      expect(eur.res.status).toBe(200);
      expect(eur.json['goalAmount']).toBe('1.234');
      expect(eur.json['goalAmountEur']).toBe('1.23');
      expect(eur.json['goalSats']).toBe(2683);
    });

    it('bills one sat when a positive fiat amount rounds to zero', async () => {
      const { res, json } = await post(
        { text: 'dust', goalCurrency: 'USD', goalAmount: '0.00000001' },
        askSpot({ ...spot, rates: { ...spot.rates, USD: '100000000.00' } }),
      );
      expect(res.status).toBe(200);
      expect(json['goalAmount']).toBe('0.00000001');
      expect(json['goalAmountUsd']).toBe('0.00');
      expect(json['goalSats']).toBe(1);
    });

    it('refuses a repayable fiat ask below half a cent, which could never be funded', async () => {
      // A fiat credit is funded when collected cents reach the typed cents
      // (half-up); 0.004 is 0 cents, a goal that is never reached.
      const dustSpot = askSpot({ ...spot, rates: { ...spot.rates, USD: '100000000.00' } });
      const dust = await post(
        {
          text: 'dust loan',
          goalCurrency: 'USD',
          goalAmount: '0.004',
          goalRepayable: true,
          goalTermDays: 30,
        },
        dustSpot,
      );
      expect(dust.res.status).toBe(400);
      expect(dust.json).toEqual({ error: 'Ask amount is unavailable' });
      expect(await dust.messageStore.listLatest(10)).toHaveLength(0);
      const halfCent = await post(
        {
          text: 'half-cent loan',
          goalCurrency: 'USD',
          goalAmount: '0.005',
          goalRepayable: true,
          goalTermDays: 30,
        },
        dustSpot,
      );
      expect(halfCent.res.status).toBe(200);
      expect(halfCent.json['goalAmountUsd']).toBe('0.01');
      expect(halfCent.json['goalTermDays']).toBe(30);
    });

    it('rounds the sat price of a fiat ask half-up', async () => {
      const { res, json } = await post(
        { text: 'up', goalCurrency: 'USD', goalAmount: '2' },
        askSpot({ ...spot, rates: { ...spot.rates, USD: '30000.00' } }),
      );
      expect(res.status).toBe(200);
      expect(json['goalSats']).toBe(6667);
      expect(json['goalAmountUsd']).toBe('2.00');
    });

    it('rejects a fiat ask whose rate cannot be parsed', async () => {
      const { res, json } = await post(
        { text: 'bad', goalCurrency: 'USD', goalAmount: '1' },
        askSpot({ ...spot, rates: { ...spot.rates, USD: 'nope' } }),
      );
      expect(res.status).toBe(400);
      expect(json).toEqual({ error: 'Ask amount is unavailable' });
    });

    it('rejects a fiat amount that is not a positive decimal', async () => {
      const zero = await post(
        { text: 'zero', goalCurrency: 'USD', goalAmount: '0' },
        askSpot(spot),
      );
      expect(zero.res.status).toBe(400);
      expect(zero.json).toEqual({
        error: 'Send either goalSats or both goalCurrency and goalAmount',
      });
    });

    it('rejects a fiat ask whose typed cents do not fit', async () => {
      const { res, json } = await post(
        { text: 'wide', goalCurrency: 'USD', goalAmount: '90071992547409.92' },
        askSpot({
          ...spot,
          rates: { ...spot.rates, USD: '900719925474099200000' },
        }),
      );
      expect(res.status).toBe(400);
      expect(json).toEqual({ error: 'Ask amount is unavailable' });
    });

    it('stores a fiat ask at the amount column limit', async () => {
      const { res, json } = await post(
        { text: 'edge', goalCurrency: 'USD', goalAmount: '999999999999.99' },
        askSpot({
          ...spot,
          rates: { ...spot.rates, USD: '900719925474099100000' },
        }),
      );
      expect(res.status).toBe(200);
      expect(json['goalAmount']).toBe('999999999999.99');
      expect(json['goalAmountUsd']).toBe('999999999999.99');
      expect(json['goalSats']).toBe(1);
    });

    it('rejects a fiat ask the amount column cannot store', async () => {
      const { res, json } = await post(
        { text: 'column', goalCurrency: 'USD', goalAmount: '90071992547409.91' },
        askSpot({
          ...spot,
          rates: { ...spot.rates, USD: '900719925474099100000' },
        }),
      );
      expect(res.status).toBe(400);
      expect(json).toEqual({ error: 'Ask amount is unavailable' });
    });

    it('leaves a missing or unusable BTC spot currency null', async () => {
      const missing = await post(
        { text: 'btc', goalCurrency: 'BTC', goalAmount: '10' },
        askSpot({ ...spot, rates: { USD: '50000.00' } }),
      );
      expect(missing.res.status).toBe(200);
      expect(missing.json['goalAmountUsd']).toBe('0.01');
      expect(missing.json['goalAmountChf']).toBeNull();
      expect(missing.json['goalAmountEur']).toBeNull();
      expect(missing.json['goalAmountPhp']).toBeNull();
      const bad = await post(
        { text: 'btc-bad', goalCurrency: 'BTC', goalAmount: '10' },
        askSpot({
          ...spot,
          rates: { USD: 'abc', CHF: '45000.00', EUR: '46000.00', PHP: '2800000.00' },
        }),
      );
      expect(bad.res.status).toBe(200);
      expect(bad.json['goalAmountUsd']).toBeNull();
      expect(bad.json['goalAmountChf']).toBe('0.00');
    });

    it('accepts a multipart currency ask', async () => {
      const form = new FormData();
      form.set('text', 'clip');
      form.set('goalCurrency', 'USD');
      form.set('goalAmount', '1.0');
      const res = await mount(await namedStore('Ada'), new InMemoryMessageStore(), {
        ...askSpot(spot),
      }).request('/messages', { method: 'POST', headers: AUTH, body: form });
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json['goalCurrency']).toBe('USD');
      expect(json['goalAmount']).toBe('1.0');
      expect(json['goalSats']).toBe(2000);
    });
  });
});

describe('PATCH /messages/:id/place', () => {
  const SHOP_ID = '11111111-1111-4111-8111-111111111111';
  const PARENT_ID = '22222222-2222-4222-8222-222222222222';
  const REPLY_ID = '33333333-3333-4333-8333-333333333333';
  const DAMUS_ID = '44444444-4444-4444-8444-444444444444';
  const GHOST_ID = '55555555-5555-4555-8555-555555555555';
  const ADDRESS = {
    street: 'Bahnhofstrasse',
    houseNumber: '1',
    postalCode: '8001',
    city: 'Zürich',
    country: 'CH',
  };
  const PIN = { lat: 47.1234567, lng: 8.5, label: 'Cafe', address: ADDRESS };
  const STORED = { lat: 47.123457, lng: 8.5, label: 'Cafe', address: ADDRESS };
  const SHOP_TEXT = 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop';
  const DESCRIPTION_ERROR =
    'Shop description must be 20 to 1000 characters and longer than the shop name';

  it('returns 401 without a session', async () => {
    const res = await mount(await seededStore()).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 for basis', async () => {
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await seededStore(), messages).request(
      '/messages/' + SHOP_ID + '/place',
      {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ place: PIN }),
      },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('returns 403 for verified', async () => {
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(await namedStore('Ada'), messages).request(
      '/messages/' + SHOP_ID + '/place',
      {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ place: PIN }),
      },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('returns 200 for moderator, initiator, and founder', async () => {
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const body = JSON.stringify({ place: PIN });
    const headers = { ...AUTH, 'content-type': 'application/json' };

    const moderatorRes = await mount(await staffStore('Ada'), messages).request(
      '/messages/' + SHOP_ID + '/place',
      { method: 'PATCH', headers, body },
    );
    expect(moderatorRes.status).toBe(200);

    const initiatorAuth = await namedStore('Ada');
    const initiatorAccount = await initiatorAuth.getAccount('acc');
    expect(initiatorAccount).toBeDefined();
    if (initiatorAccount === undefined) {
      throw new Error('expected account');
    }
    await initiatorAuth.updateAccount({ ...initiatorAccount, role: 'initiator' });
    const initiatorRes = await mount(initiatorAuth, messages).request(
      '/messages/' + SHOP_ID + '/place',
      { method: 'PATCH', headers, body },
    );
    expect(initiatorRes.status).toBe(200);

    const founderAuth = await staffStore('Ada');
    const founderAccount = await founderAuth.getAccount('acc');
    expect(founderAccount).toBeDefined();
    if (founderAccount === undefined) {
      throw new Error('expected account');
    }
    await founderAuth.updateAccount({ ...founderAccount, role: 'founder' });
    const founderRes = await mount(founderAuth, messages).request(
      '/messages/' + SHOP_ID + '/place',
      { method: 'PATCH', headers, body },
    );
    expect(founderRes.status).toBe(200);
  });

  it('returns 200 with a labeled pin, public GET place, and unchanged text and eventId', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json['place']).toEqual(STORED);
    expect(json).not.toHaveProperty('deletedAt');
    expect(json).not.toHaveProperty('deletedBy');
    expect(json).toHaveProperty('replyCount');
    const stored = await messages.getById(SHOP_ID);
    expect(stored?.eventId).toBe('ee'.repeat(32));
    expect(stored?.text).toBe(SHOP_TEXT);
    expect((await messages.listPlaces(10)).map((row) => row.id)).toContain(SHOP_ID);
    const publicRes = await mount(new InMemoryAuthStore(), messages).request(
      '/messages/' + SHOP_ID,
    );
    expect(publicRes.status).toBe(200);
    const publicJson = (await publicRes.json()) as Record<string, unknown>;
    expect(publicJson['place']).toEqual(STORED);
    expect(publicJson).not.toHaveProperty('deletedAt');
    expect(publicJson).not.toHaveProperty('deletedBy');
  });

  it('returns 200 when replacing the pin', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setPlace(SHOP_ID, { lat: 46.1, lng: 7.1, label: 'Old', address: null });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { place: unknown }).place).toEqual(STORED);
    expect((await messages.getById(SHOP_ID))?.place).toEqual(STORED);
  });

  it('returns 400 when place null would clear the shop name', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      place: STORED,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: null }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Shop name is required' });
    expect((await messages.getById(SHOP_ID))?.place).toEqual(STORED);
    expect((await messages.listPlaces(10)).map((row) => row.id)).toContain(SHOP_ID);
  });

  it('returns 400 for an unlabeled pin', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 47.1, lng: 8.5, label: null } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Shop name is required' });
    expect((await messages.getById(SHOP_ID))?.place ?? null).toBeNull();
  });

  it('returns 400 when a shop pin has no address', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 47.1, lng: 8.5, label: 'Cafe' } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Shop address is required' });
    expect((await messages.getById(SHOP_ID))?.place ?? null).toBeNull();
  });

  it('returns 400 when the shop name contains the street', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        place: { lat: 47.1, lng: 8.5, label: 'Cafe Bahnhofstrasse', address: ADDRESS },
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Shop name must not contain the address' });
    expect((await messages.getById(SHOP_ID))?.place ?? null).toBeNull();
  });

  it('returns 400 when a complete pin name is not shorter than the stored description', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Coffee roasted on site.\n\n#21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const existing = { lat: 46.1, lng: 7.1, label: 'Old', address: null };
    await messages.setPlace(SHOP_ID, existing);
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        place: {
          lat: 47.1,
          lng: 8.5,
          label: 'Neighborhood Espresso House',
          address: ADDRESS,
        },
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: DESCRIPTION_ERROR });
    expect((await messages.getById(SHOP_ID))?.place).toEqual(existing);
  });

  it('returns 400 when a complete pin is set on a shop whose description is under 20 characters', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: DESCRIPTION_ERROR });
    expect((await messages.getById(SHOP_ID))?.place ?? null).toBeNull();
  });

  it('returns 200 when a complete pin is set on a shop with a valid stored description', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { place: unknown }).place).toEqual(STORED);
  });

  it('returns 400 when place null is sent for a shop with a short description', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      place: STORED,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: null }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Shop name is required' });
    expect((await messages.getById(SHOP_ID))?.place).toEqual(STORED);
  });

  it('returns 200 when the text is #21giftsshop', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Coffee roasted on site and served at the bar every morning.\n\n#21giftsshop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { place: unknown }).place).toEqual(STORED);
  });

  it('returns 400 for #21GiftsShopper and leaves the stored place unchanged', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: '#21GiftsShopper',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: STORED,
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 46.2, lng: 7.2, label: 'Nope' } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only a shop note can set a place' });
    expect((await messages.getById(SHOP_ID))?.place).toEqual(STORED);
  });

  it('returns 400 for a reply whose text contains the shop hashtag', async () => {
    const auth = await staffStore('Ada');
    const createdAt = new Date(now());
    // create() stores a reply pin as null, so the invalid pair is seeded here.
    const messages = new InMemoryMessageStore([
      {
        id: PARENT_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'parent',
        createdAt,
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      },
      {
        id: REPLY_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'Shop #21GiftsShop',
        createdAt,
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        parentId: PARENT_ID,
        place: STORED,
      },
    ]);
    const res = await mount(auth, messages).request('/messages/' + REPLY_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 46.2, lng: 7.2, label: 'Nope' } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A reply cannot include a place' });
    expect((await messages.getById(REPLY_ID))?.place).toEqual(STORED);
  });

  it('returns 400 for a top-level note without a shop hashtag', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'hello',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: STORED,
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 46.2, lng: 7.2, label: 'Nope' } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only a shop note can set a place' });
    expect((await messages.getById(SHOP_ID))?.place).toEqual(STORED);
  });

  it('returns 404 for an unknown UUID, a non-UUID id, and a hidden shop row', async () => {
    const auth = await staffStore('Ada');
    const unknown = await mount(auth, new InMemoryMessageStore()).request(
      '/messages/' + SHOP_ID + '/place',
      {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ place: PIN }),
      },
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Not found' });

    const badId = await mount(auth).request('/messages/not-a-uuid/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(badId.status).toBe(404);
    expect(await badId.json()).toEqual({ error: 'Not found' });

    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: STORED,
    });
    expect(await messages.markDeleted(SHOP_ID, new Date(now()), 'acc')).toBe(true);
    const hidden = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 46.2, lng: 7.2, label: 'Nope' } }),
    });
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: 'Not found' });
    expect((await messages.getById(SHOP_ID))?.place).toEqual(STORED);
  });

  it('returns 400 for a non-JSON body', async () => {
    const auth = await staffStore('Ada');
    for (const body of ['not-json', 'null', '[]', '1']) {
      const res = await mount(auth).request('/messages/' + SHOP_ID + '/place', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid body' });
    }
  });

  it('returns 400 when the JSON object has no place key and leaves the pin unchanged', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: STORED,
    });
    const res = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ lat: 46.2 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect((await messages.getById(SHOP_ID))?.place).toEqual(STORED);
  });

  it('returns 400 for an out-of-range coordinate', async () => {
    const res = await mount(await staffStore('Ada')).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 91, lng: 8.5 } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Place must be a latitude and longitude' });
  });

  it('returns 400 for a label longer than 80 characters', async () => {
    const res = await mount(await staffStore('Ada')).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: { lat: 47.1, lng: 8.5, label: 'x'.repeat(81) } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Place label must be at most 80 characters' });
  });

  it('returns 503 and logs messages.place.failed when setPlace throws', async () => {
    const base = new InMemoryMessageStore();
    await base.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const liveShopRow = await base.getById(SHOP_ID);
    expect(liveShopRow).toBeDefined();
    if (liveShopRow === undefined) {
      throw new Error('expected shop');
    }
    expect(liveShopRow.deletedAt).toBeNull();
    expect(liveShopRow.parentId).toBeNull();
    warn.mockClear();
    const res = await mount(
      await staffStore('Ada'),
      throwingStore({
        getById: async () => liveShopRow,
        setPlace: async () => {
          throw new Error('boom');
        },
      }),
    ).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.place.failed')).toBe(true);
  });

  it('returns 404 when getById returns a live shop row but setPlace returns false', async () => {
    const base = new InMemoryMessageStore();
    await base.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const liveShopRow = await base.getById(SHOP_ID);
    expect(liveShopRow).toBeDefined();
    if (liveShopRow === undefined) {
      throw new Error('expected shop');
    }
    const res = await mount(
      await staffStore('Ada'),
      throwingStore({
        getById: async () => liveShopRow,
        setPlace: async () => false,
      }),
    ).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 when setPlace succeeds but the row is gone on reload', async () => {
    const base = new InMemoryMessageStore();
    await base.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const liveShopRow = await base.getById(SHOP_ID);
    expect(liveShopRow).toBeDefined();
    if (liveShopRow === undefined) {
      throw new Error('expected shop');
    }
    let remaining = 1;
    const res = await mount(
      await staffStore('Ada'),
      throwingStore({
        getById: async () => {
          if (remaining > 0) {
            remaining -= 1;
            return liveShopRow;
          }
          return undefined;
        },
        setPlace: async () => true,
      }),
    ).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 200 for a Damus-only shop row with no role', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: DAMUS_ID,
      accountId: null,
      name: 'aabbccdd…8899',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'ab'.repeat(32),
      eventId: 'ee'.repeat(32),
    });
    const res = await mount(auth, messages).request('/messages/' + DAMUS_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).not.toHaveProperty('role');
    expect(json['place']).toEqual(STORED);
  });

  it('returns 200 with role basis when the shop author account is missing', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: GHOST_ID,
      accountId: 'gone',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await mount(auth, messages).request('/messages/' + GHOST_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: PIN }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { role: string }).role).toBe('basis');
  });
});

describe('PATCH /messages/:id/shop-account', () => {
  const SHOP_ID = '11111111-1111-4111-8111-111111111111';
  const PARENT_ID = '22222222-2222-4222-8222-222222222222';
  const REPLY_ID = '33333333-3333-4333-8333-333333333333';
  const DAMUS_ID = '44444444-4444-4444-8444-444444444444';
  const GHOST_ID = '55555555-5555-4555-8555-555555555555';
  const SHOP_ACCOUNT = { id: 'shop-acc', username: 'shopkeep', name: 'Shop Name' };
  const OTHER_ACCOUNT = { id: 'other-acc', username: 'otherkeep', name: 'Other' };

  async function addAccount(
    auth: InMemoryAuthStore,
    account: { id: string; username: string; name: string | null },
    viewKey: string,
  ): Promise<void> {
    await auth.createAccount({
      id: account.id,
      linkingKey: null,
      role: 'basis',
      name: account.name,
      username: account.username,
      forumLawsDismissed: false,
      location: null,
      viewKey,
      createdAt: 2_000_000,
      rulesAgreedAt: null,
    });
  }

  function patchShop(
    auth: InMemoryAuthStore,
    id: string,
    body: unknown,
    messages?: InMemoryMessageStore,
  ) {
    const headers = { ...AUTH, 'content-type': 'application/json' };
    return mount(auth, messages ?? new InMemoryMessageStore()).request(
      '/messages/' + id + '/shop-account',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify(body),
      },
    );
  }

  it('returns 401 without a session', async () => {
    const res = await mount(await seededStore()).request('/messages/' + SHOP_ID + '/shop-account', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: null }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 for basis', async () => {
    const res = await patchShop(await seededStore(), SHOP_ID, { username: 'shopkeep' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('returns 403 for verified', async () => {
    const res = await patchShop(await namedStore('Ada'), SHOP_ID, { username: 'shopkeep' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('returns 200 with shopAccount and leaves text, place, and eventId', async () => {
    const auth = await staffStore('Ada');
    await addAccount(auth, SHOP_ACCOUNT, 'c'.repeat(64));
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    await messages.setPlace(SHOP_ID, { lat: 47.1, lng: 8.5, label: 'Pin', address: null });
    warn.mockClear();
    const res = await patchShop(auth, SHOP_ID, { username: '  @ShopKeep  ' }, messages);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json['shopAccount']).toEqual(SHOP_ACCOUNT);
    expect(json).not.toHaveProperty('deletedAt');
    expect(json).not.toHaveProperty('deletedBy');
    expect(json).toHaveProperty('replyCount');
    const stored = await messages.getById(SHOP_ID);
    expect(stored?.shopAccount).toEqual(SHOP_ACCOUNT);
    expect(stored?.eventId).toBe('ee'.repeat(32));
    expect(stored?.text).toBe('Shop #21GiftsShop');
    expect(stored?.place).toEqual({ lat: 47.1, lng: 8.5, label: 'Pin', address: null });
    const logged = parsedEvents(warn).find((e) => e['event'] === 'messages.shop_account.updated');
    expect(logged).toMatchObject({
      messageId: SHOP_ID,
      accountId: 'acc',
      role: 'moderator',
    });
    expect(JSON.stringify(logged)).not.toContain('Shop #21GiftsShop');
    const publicRes = await mount(new InMemoryAuthStore(), messages).request(
      '/messages/' + SHOP_ID,
    );
    expect(publicRes.status).toBe(200);
    const publicJson = (await publicRes.json()) as Record<string, unknown>;
    expect(publicJson['shopAccount']).toEqual(SHOP_ACCOUNT);
    expect(publicJson['accountId']).toBe('acc');
  });

  it('returns 200 when replacing the shop account', async () => {
    const auth = await staffStore('Ada');
    await addAccount(auth, SHOP_ACCOUNT, 'c'.repeat(64));
    await addAccount(auth, OTHER_ACCOUNT, 'd'.repeat(64));
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, SHOP_ID, { username: 'otherkeep' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { shopAccount: unknown }).shopAccount).toEqual(OTHER_ACCOUNT);
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(OTHER_ACCOUNT);
  });

  it('returns 400 when username null would clear the shop account', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setPlace(SHOP_ID, { lat: 47.1, lng: 8.5, label: 'Pin', address: null });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, SHOP_ID, { username: null }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A shop note needs a shop account' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
    expect((await messages.getById(SHOP_ID))?.place).toEqual({
      lat: 47.1,
      lng: 8.5,
      label: 'Pin',
      address: null,
    });
    expect((await messages.getById(SHOP_ID))?.text).toBe('Shop #21GiftsShop');
  });

  it('returns 200 when the text is #21giftsshop', async () => {
    const auth = await staffStore('Ada');
    await addAccount(auth, SHOP_ACCOUNT, 'c'.repeat(64));
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: '#21giftsshop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await patchShop(auth, SHOP_ID, { username: '@shopkeep' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { shopAccount: unknown }).shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 200 with an empty name when the account name is null', async () => {
    const auth = await staffStore('Ada');
    const staff = await auth.getAccount('acc');
    expect(staff).toBeDefined();
    if (staff === undefined) {
      throw new Error('expected account');
    }
    vi.spyOn(auth, 'getAccountByUsername').mockResolvedValue({
      ...staff,
      id: 'nameless',
      username: 'shopkeep',
      name: null,
    });
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await patchShop(auth, SHOP_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { shopAccount: { name: string } }).shopAccount.name).toBe('');
  });

  it('returns 400 for #21GiftsShopper and leaves the stored shop account unchanged', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: '#21GiftsShopper',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, SHOP_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only a shop note can set a shop account' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 400 for a reply whose text contains the shop hashtag', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: PARENT_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'parent',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.create({
      id: REPLY_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: PARENT_ID,
    });
    await messages.setShopAccount(REPLY_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, REPLY_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A reply cannot include a shop account' });
    expect((await messages.getById(REPLY_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 400 for a top-level note without a shop hashtag', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'hello',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, SHOP_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only a shop note can set a shop account' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 404 for an unknown UUID, a non-UUID id, and a hidden shop row', async () => {
    const auth = await staffStore('Ada');
    await addAccount(auth, SHOP_ACCOUNT, 'c'.repeat(64));
    const unknown = await patchShop(auth, SHOP_ID, { username: 'shopkeep' });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Not found' });

    const badId = await patchShop(auth, 'not-a-uuid', { username: 'shopkeep' });
    expect(badId.status).toBe(404);
    expect(await badId.json()).toEqual({ error: 'Not found' });

    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    expect(await messages.markDeleted(SHOP_ID, new Date(now()), 'acc')).toBe(true);
    const hidden = await patchShop(auth, SHOP_ID, { username: 'other' }, messages);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: 'Not found' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 400 for a non-JSON body', async () => {
    const auth = await staffStore('Ada');
    for (const body of ['not-json', 'null', '[]', '1']) {
      const res = await mount(auth).request('/messages/' + SHOP_ID + '/shop-account', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid body' });
    }
  });

  it('returns 400 when the JSON object has no username key', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, SHOP_ID, { name: 'shopkeep' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 400 when the username is not valid', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    for (const username of ['not a user', 1, '']) {
      const res = await patchShop(auth, SHOP_ID, { username }, messages);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Username is not valid' });
    }
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 404 when no account has that username', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await patchShop(auth, SHOP_ID, { username: 'missing' }, messages);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No account with that username' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toBeNull();
  });

  it('returns 404 when the stored username is blank', async () => {
    const auth = await staffStore('Ada');
    const staff = await auth.getAccount('acc');
    expect(staff).toBeDefined();
    if (staff === undefined) {
      throw new Error('expected account');
    }
    vi.spyOn(auth, 'getAccountByUsername').mockResolvedValue({
      ...staff,
      username: '   ',
    });
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, SHOP_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No account with that username' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 404 when the stored username is null', async () => {
    const auth = await staffStore('Ada');
    const staff = await auth.getAccount('acc');
    expect(staff).toBeDefined();
    if (staff === undefined) {
      throw new Error('expected account');
    }
    vi.spyOn(auth, 'getAccountByUsername').mockResolvedValue({
      ...staff,
      username: null,
    });
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    await messages.setShopAccount(SHOP_ID, SHOP_ACCOUNT);
    const res = await patchShop(auth, SHOP_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No account with that username' });
    expect((await messages.getById(SHOP_ID))?.shopAccount).toEqual(SHOP_ACCOUNT);
  });

  it('returns 503 and logs messages.shop_account.failed when setShopAccount throws', async () => {
    const base = new InMemoryMessageStore();
    await base.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const liveShopRow = await base.getById(SHOP_ID);
    expect(liveShopRow).toBeDefined();
    if (liveShopRow === undefined) {
      throw new Error('expected shop');
    }
    warn.mockClear();
    const res = await mount(
      await staffStore('Ada'),
      throwingStore({
        getById: async () => liveShopRow,
        setShopAccount: async () => {
          throw new Error('boom');
        },
      }),
    ).request('/messages/' + SHOP_ID + '/shop-account', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'ada' }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Messages are unavailable' });
    expect(parsedEvents(warn).some((e) => e['event'] === 'messages.shop_account.failed')).toBe(
      true,
    );
  });

  it('returns 404 when setShopAccount returns false', async () => {
    const base = new InMemoryMessageStore();
    await base.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const liveShopRow = await base.getById(SHOP_ID);
    expect(liveShopRow).toBeDefined();
    if (liveShopRow === undefined) {
      throw new Error('expected shop');
    }
    const res = await mount(
      await staffStore('Ada'),
      throwingStore({
        getById: async () => liveShopRow,
        setShopAccount: async () => false,
      }),
    ).request('/messages/' + SHOP_ID + '/shop-account', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'ada' }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 404 when setShopAccount succeeds but the row is gone on reload', async () => {
    const base = new InMemoryMessageStore();
    await base.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const liveShopRow = await base.getById(SHOP_ID);
    expect(liveShopRow).toBeDefined();
    if (liveShopRow === undefined) {
      throw new Error('expected shop');
    }
    let remaining = 1;
    const res = await mount(
      await staffStore('Ada'),
      throwingStore({
        getById: async () => {
          if (remaining > 0) {
            remaining -= 1;
            return liveShopRow;
          }
          return undefined;
        },
        setShopAccount: async () => true,
      }),
    ).request('/messages/' + SHOP_ID + '/shop-account', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'ada' }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns 200 for a Damus-only shop row with no role', async () => {
    const auth = await staffStore('Ada');
    await addAccount(auth, SHOP_ACCOUNT, 'c'.repeat(64));
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: DAMUS_ID,
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      ...unsignedNostrDefaults(),
      authorPubkey: 'ab'.repeat(32),
      eventId: 'ee'.repeat(32),
    });
    const res = await patchShop(auth, DAMUS_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).not.toHaveProperty('role');
    expect(json['shopAccount']).toEqual(SHOP_ACCOUNT);
  });

  it('returns 200 with role basis when the shop author account is missing', async () => {
    const auth = await staffStore('Ada');
    await addAccount(auth, SHOP_ACCOUNT, 'c'.repeat(64));
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: GHOST_ID,
      accountId: 'gone',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const res = await patchShop(auth, GHOST_ID, { username: 'shopkeep' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { role: string }).role).toBe('basis');
  });
});

describe('shop place outbox after forum writes', () => {
  const SHOP_ID = '66666666-6666-4666-8666-666666666666';
  const ADDRESS = {
    street: 'Bahnhofstrasse',
    houseNumber: '1',
    postalCode: '8001',
    city: 'Zürich',
    country: 'CH',
  };
  const PIN = { lat: 47.3, lng: 8.5, label: 'Stall', address: ADDRESS };
  const SHOP_TEXT = 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop';
  const SHOP_ACCOUNT = { id: 'shop-acc', username: 'shopkeep', name: 'Shop Name' };
  const SHOP_KEK = new Uint8Array(32).fill(9);

  async function addShopkeep(auth: InMemoryAuthStore): Promise<void> {
    await auth.createAccount({
      id: SHOP_ACCOUNT.id,
      linkingKey: null,
      role: 'basis',
      name: SHOP_ACCOUNT.name,
      username: SHOP_ACCOUNT.username,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'c'.repeat(64),
      createdAt: 2_000_000,
      rulesAgreedAt: null,
    });
  }

  async function shopNote(
    messages: InMemoryMessageStore,
    overrides: Partial<MessageRow> = {},
  ): Promise<void> {
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: SHOP_TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      ...overrides,
    });
  }

  /** Routes with a shop identity store, so a write's outbox effect is visible. */
  function mountShops(
    auth: InMemoryAuthStore,
    messages: InMemoryMessageStore,
  ): { app: Hono; shops: InMemoryShopIdentityStore } {
    const shops = new InMemoryShopIdentityStore(messages);
    return { app: mount(auth, messages, { shopIdentities: shops, shopKek: SHOP_KEK }), shops };
  }

  function patch(app: Hono, path: string, body: unknown): Promise<Response> {
    return Promise.resolve(
      app.request('/messages/' + SHOP_ID + path, {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  }

  it('creates no identity for a pinned shop without a till account, and only one when the till is named, also on a replay', async () => {
    const messages = new InMemoryMessageStore();
    const auth = await namedStore('Ada');
    await addShopkeep(auth);
    const { app, shops } = mountShops(auth, messages);
    const rejected = await app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: SHOP_TEXT,
        place: PIN,
        photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: 'A shop note needs a shop account' });
    expect(await shops.listAll()).toEqual([]);
    const body = JSON.stringify({
      text: SHOP_TEXT,
      place: PIN,
      photo: { contentType: 'image/jpeg', data: JPEG_B64 },
      shopUsername: 'shopkeep',
    });
    const post = (): Promise<Response> =>
      Promise.resolve(
        app.request('/messages', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body,
        }),
      );
    const first = await post();
    expect(first.status).toBe(200);
    const createdId = ((await first.json()) as { id: string }).id;
    expect((await shops.listAll()).map((row) => row.messageId)).toEqual([createdId]);
    const second = await post();
    expect(second.status).toBe(200);
    expect(((await second.json()) as { id: string }).id).toBe(createdId);
    expect((await shops.listAll()).map((row) => row.messageId)).toEqual([createdId]);
    // A fresh mount: the post limiter of the first one is spent.
    const other = mountShops(await namedStore('Ada'), new InMemoryMessageStore());
    const plain = await other.app.request('/messages', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'plain pin', place: PIN }),
    });
    expect(plain.status).toBe(200);
    expect(await other.shops.listAll()).toEqual([]);
  });

  it('queues the place of a listed shop on every pin write, and refuses to clear the name', async () => {
    const auth = await staffStore('Ada');
    await addShopkeep(auth);
    const messages = new InMemoryMessageStore();
    await shopNote(messages, { shopAccount: SHOP_ACCOUNT });
    const { app, shops } = mountShops(auth, messages);
    expect((await patch(app, '/place', { place: PIN })).status).toBe(200);
    expect(await shops.getByMessageId(SHOP_ID)).toMatchObject({
      ocpPlacePending: true,
      ocpPlaceGeneration: 1,
    });
    const moved = { lat: 1, lng: 2, label: 'New', address: ADDRESS };
    expect((await patch(app, '/place', { place: moved })).status).toBe(200);
    expect((await shops.getByMessageId(SHOP_ID))?.ocpPlaceGeneration).toBe(2);
    // A shop name cannot be cleared, so a null pin is refused and nothing is queued.
    expect((await patch(app, '/place', { place: null })).status).toBe(400);
    expect((await messages.getById(SHOP_ID))?.place).toEqual(moved);
    expect(await shops.getByMessageId(SHOP_ID)).toMatchObject({
      ocpPlacePending: true,
      ocpPlaceGeneration: 2,
    });
  });

  it('creates the key when a shop-account change lists a shop, and queues the place only with a pin', async () => {
    const authWithPlace = await staffStore('Ada');
    await addShopkeep(authWithPlace);
    const placed = new InMemoryMessageStore();
    await shopNote(placed);
    await placed.setPlace(SHOP_ID, PIN);
    const withPlace = mountShops(authWithPlace, placed);
    expect(await withPlace.shops.listAll()).toEqual([]);
    const placedRes = await patch(withPlace.app, '/shop-account', { username: 'shopkeep' });
    expect(placedRes.status).toBe(200);
    const identity = await withPlace.shops.getByMessageId(SHOP_ID);
    expect(identity).toMatchObject({
      ocpPlacePending: true,
      ocpPlaceGeneration: 1,
      profileName: 'Stall',
    });
    expect(((await placedRes.json()) as { shopNpub: string | null }).shopNpub).toBe(
      shopNpub(identity!),
    );

    const authWithoutPlace = await staffStore('Ada');
    await addShopkeep(authWithoutPlace);
    const bare = new InMemoryMessageStore();
    await shopNote(bare);
    const withoutPlace = mountShops(authWithoutPlace, bare);
    const bareRes = await patch(withoutPlace.app, '/shop-account', { username: 'shopkeep' });
    expect(bareRes.status).toBe(200);
    expect(((await bareRes.json()) as { shopNpub: string | null }).shopNpub).toBeNull();
    expect(await withoutPlace.shops.getByMessageId(SHOP_ID)).toMatchObject({
      profileName: 'Coffee roasted on site and served at the bar every morning.',
      ocpPlacePending: true,
      ocpPlaceGeneration: 1,
    });
    expect(await placePass(withoutPlace.shops, bare)).toEqual([]);
    expect(await withoutPlace.shops.getByMessageId(SHOP_ID)).toMatchObject({
      ocpPlacePending: false,
    });
  });

  it('queues the place push when a listed shop is hidden', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages, { shopAccount: SHOP_ACCOUNT, place: PIN });
    const { app, shops } = mountShops(auth, messages);
    await shops.ensureListed(SHOP_ID, SHOP_KEK);
    await shops.claimPlaces(1, 60_000);
    expect((await shops.getByMessageId(SHOP_ID))?.ocpPlaceGeneration).toBe(1);
    const res = await app.request('/messages/' + SHOP_ID, { method: 'DELETE', headers: AUTH });
    expect(res.status).toBe(204);
    expect(await shops.getByMessageId(SHOP_ID)).toMatchObject({
      ocpPlacePending: true,
      ocpPlaceGeneration: 2,
    });
  });

  it('creates no identity when hiding a shop without a place or a note that is not a shop', async () => {
    const shopMessages = new InMemoryMessageStore();
    await shopNote(shopMessages);
    const shop = mountShops(await staffStore('Ada'), shopMessages);
    const shopRes = await shop.app.request('/messages/' + SHOP_ID, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(shopRes.status).toBe(204);
    expect(await shop.shops.listAll()).toEqual([]);

    const plainMessages = new InMemoryMessageStore();
    await shopNote(plainMessages, { text: 'plain note' });
    const plain = mountShops(await staffStore('Ada'), plainMessages);
    const plainRes = await plain.app.request('/messages/' + SHOP_ID, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(plainRes.status).toBe(204);
    expect(await plain.shops.listAll()).toEqual([]);
  });

  type SentPlace = { method: string; body: Record<string, unknown> };

  /** One place pass of the outbox against a recording map; returns what it sent. */
  async function placePass(
    shops: InMemoryShopIdentityStore,
    messages: InMemoryMessageStore,
  ): Promise<SentPlace[]> {
    const sent: SentPlace[] = [];
    const mapPush: MapPush = {
      baseUrl: 'http://map.test',
      token: 'ingest',
      fetchImpl: (_input, init) => {
        sent.push({
          method: String(init.method),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
    };
    await runOcpPlaceOutboxPass({ identities: shops, messages, mapPush });
    return sent;
  }

  /** A listed, keyed shop whose place the map already confirmed. */
  async function confirmedShop(): Promise<{
    app: Hono;
    shops: InMemoryShopIdentityStore;
    messages: InMemoryMessageStore;
  }> {
    const auth = await staffStore('Ada');
    await addShopkeep(auth);
    const messages = new InMemoryMessageStore();
    await shopNote(messages, { shopAccount: SHOP_ACCOUNT, place: PIN });
    const { app, shops } = mountShops(auth, messages);
    await shops.ensureListed(SHOP_ID, SHOP_KEK);
    expect((await placePass(shops, messages)).map((call) => call.method)).toEqual(['PUT']);
    return { app, shops, messages };
  }

  const LONG_TEXT = 'Coffee roasted on site and served at the bar all day long.';
  const MOVED = { lat: 47.31, lng: 8.51, label: 'Stall', address: ADDRESS };

  it.each([
    ['place', '/place', { place: MOVED }],
    ['text', '/text', { text: LONG_TEXT }],
    ['shop-account', '/shop-account', { username: 'shopkeep' }],
  ])(
    'sends DELETE when a listed shop is hidden after a %s write and before the send',
    async (_label, path, payload) => {
      const { app, shops, messages } = await confirmedShop();
      expect((await patch(app, path, payload)).status).toBe(200);
      expect(await messages.markDeleted(SHOP_ID, new Date(now()), 'staff')).toBe(true);
      const sent = await placePass(shops, messages);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.method).toBe('DELETE');
      expect(sent[0]?.body).toEqual({ origin: '21gifts', externalId: SHOP_ID, revision: 2 });
    },
  );

  it('sends nothing when a concurrent pin drops its address', async () => {
    const { app, shops, messages } = await confirmedShop();
    expect((await patch(app, '/place', { place: MOVED })).status).toBe(200);
    // A concurrent writer leaves the pin without its address. The shop stays
    // public, so the map place is left as it is.
    expect(await messages.setPlace(SHOP_ID, { ...MOVED, address: null })).toBe(true);
    expect(await placePass(shops, messages)).toEqual([]);
  });

  it('sends nothing when the text changes after the pin loses its address', async () => {
    const { app, shops, messages } = await confirmedShop();
    expect(await messages.setPlace(SHOP_ID, { ...PIN, address: null })).toBe(true);
    // An incomplete pin skips the description check, so the short text is stored.
    const res = await patch(app, '/text', { text: 'Cafe Sol' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe('Cafe Sol\n\n#21GiftsShop');
    expect(await placePass(shops, messages)).toEqual([]);
    expect(await shops.getByMessageId(SHOP_ID)).toMatchObject({ profileName: 'Stall' });
  });

  it('mints a key and sends nothing for a text write on a shop that has no address', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages, {
      shopAccount: SHOP_ACCOUNT,
      place: { ...PIN, label: 'Neighborhood Espresso House', address: null },
    });
    const { app, shops } = mountShops(auth, messages);
    expect((await patch(app, '/text', { text: 'Cafe Sol' })).status).toBe(200);
    expect(await shops.getByMessageId(SHOP_ID)).toMatchObject({
      profileName: 'Neighborhood Espresso House',
      ocpPlacePending: true,
      ocpPlaceGeneration: 1,
    });
    expect(await placePass(shops, messages)).toEqual([]);
  });

  it('sends the place that is stored when a refused clear is followed by a real write', async () => {
    const refused = await confirmedShop();
    expect((await patch(refused.app, '/place', { place: null })).status).toBe(400);
    expect((await refused.messages.getById(SHOP_ID))?.place).toEqual(PIN);
    expect((await patch(refused.app, '/place', { place: MOVED })).status).toBe(200);
    const sent = await placePass(refused.shops, refused.messages);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe('PUT');
    expect(sent[0]?.body).toMatchObject({ externalId: SHOP_ID, lat: MOVED.lat, revision: 2 });

    const dropped = await confirmedShop();
    expect((await patch(dropped.app, '/place', { place: MOVED })).status).toBe(200);
    expect(await dropped.messages.setPlace(SHOP_ID, null)).toBe(true);
    expect(await placePass(dropped.shops, dropped.messages)).toEqual([]);
  });

  it('sends DELETE when a listed shop is hidden after a refused clear', async () => {
    const { app, shops, messages } = await confirmedShop();
    expect((await patch(app, '/place', { place: null })).status).toBe(400);
    expect((await messages.getById(SHOP_ID))?.place).toEqual(PIN);
    const res = await app.request('/messages/' + SHOP_ID, { method: 'DELETE', headers: AUTH });
    expect(res.status).toBe(204);
    const sent = await placePass(shops, messages);
    expect(sent.map((call) => call.method)).toEqual(['DELETE']);
    expect(sent[0]?.body).toEqual({ origin: '21gifts', externalId: SHOP_ID, revision: 2 });
  });
});

describe('PATCH /messages/:id/text and GET /messages/:id/edits', () => {
  const SHOP_ID = '11111111-1111-4111-8111-111111111111';
  const REPLY_ID = '33333333-3333-4333-8333-333333333333';
  const PLAIN_ID = '66666666-6666-4666-8666-666666666666';
  const EVENT_ID = 'ee'.repeat(32);

  async function roleStore(role: 'initiator' | 'founder'): Promise<InMemoryAuthStore> {
    const auth = await staffStore('Ada');
    const existing = await auth.getAccount('acc');
    if (existing === undefined) {
      throw new Error('expected account');
    }
    await auth.updateAccount({ ...existing, role });
    return auth;
  }

  async function shopNote(
    messages: InMemoryMessageStore,
    overrides: Partial<MessageRow> = {},
  ): Promise<void> {
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Cafe\n\n#21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: EVENT_ID,
      ...overrides,
    });
  }

  function patchText(
    auth: InMemoryAuthStore,
    id: string,
    body: unknown,
    messages: InMemoryMessageStore = new InMemoryMessageStore(),
  ) {
    return mount(auth, messages).request('/messages/' + id + '/text', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('returns 401 without a session', async () => {
    const res = await mount(await seededStore()).request('/messages/' + SHOP_ID + '/text', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Cafe' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    const edits = await mount(await seededStore()).request('/messages/' + SHOP_ID + '/edits');
    expect(edits.status).toBe(401);
  });

  it('returns 403 below moderator', async () => {
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const basis = await patchText(await seededStore(), SHOP_ID, { text: 'Cafe' }, messages);
    expect(basis.status).toBe(403);
    const verified = await patchText(await namedStore('Ada'), SHOP_ID, { text: 'Cafe' }, messages);
    expect(verified.status).toBe(403);
    const listed = await mount(await namedStore('Ada'), messages).request(
      '/messages/' + SHOP_ID + '/edits',
      { headers: AUTH },
    );
    expect(listed.status).toBe(403);
  });

  it('returns 404 for a non-UUID id and 400 for a bad body or text that cannot be stored', async () => {
    const auth = await staffStore('Ada');
    const badId = await patchText(auth, 'nope', { text: 'Cafe' });
    expect(badId.status).toBe(404);
    expect(await badId.json()).toEqual({ error: 'Not found' });
    const missingText = await patchText(auth, SHOP_ID, {});
    expect(missingText.status).toBe(400);
    expect(await missingText.json()).toEqual({ error: 'Invalid body' });
    const numberText = await patchText(auth, SHOP_ID, { text: 1 });
    expect(numberText.status).toBe(400);
    const arrayBody = await mount(auth).request('/messages/' + SHOP_ID + '/text', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify(['Cafe']),
    });
    expect(arrayBody.status).toBe(400);
    const control = await patchText(auth, SHOP_ID, { text: 'bad\u0000text' });
    expect(control.status).toBe(400);
    expect(await control.json()).toEqual({ error: 'Text must be 1–8000 characters' });
    const tooLong = await patchText(auth, SHOP_ID, { text: 'a'.repeat(8001) });
    expect(tooLong.status).toBe(400);
  });

  it('returns 404 for a hidden note, 400 for a reply, and 400 for a non-shop note', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    await messages.create({
      id: REPLY_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Reply #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: SHOP_ID,
    });
    const reply = await patchText(auth, REPLY_ID, { text: 'Next' }, messages);
    expect(reply.status).toBe(400);
    expect(await reply.json()).toEqual({ error: 'A reply cannot be edited' });
    await messages.markDeleted(SHOP_ID, new Date(now()), 'acc');
    const hidden = await patchText(auth, SHOP_ID, { text: 'Next' }, messages);
    expect(hidden.status).toBe(404);
    await messages.create({
      id: PLAIN_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Hello',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const plain = await patchText(auth, PLAIN_ID, { text: 'Next' }, messages);
    expect(plain.status).toBe(400);
    expect(await plain.json()).toEqual({ error: 'Only a shop note can be edited' });
  });

  it('rejects empty text without media and a body that would exceed the cap after the tag', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const empty = await patchText(auth, SHOP_ID, { text: '   ' }, messages);
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({
      error: 'Text must be 1–8000 characters or include a photo',
    });
    const capped = await patchText(auth, SHOP_ID, { text: 'a'.repeat(8000) }, messages);
    expect(capped.status).toBe(400);
    expect(await capped.json()).toEqual({ error: 'Text must be 1–8000 characters' });
    expect((await messages.getById(SHOP_ID))?.text).toBe('Cafe\n\n#21GiftsShop');
    expect(await messages.listEdits(SHOP_ID)).toEqual([]);
  });

  it('lets a moderator, an initiator, and a founder replace text and keep the shop tag', async () => {
    for (const role of ['moderator', 'initiator', 'founder'] as const) {
      const auth = role === 'moderator' ? await staffStore('Ada') : await roleStore(role);
      const messages = new InMemoryMessageStore();
      await shopNote(messages);
      const res = await patchText(auth, SHOP_ID, { text: 'Cafe Sol' }, messages);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { text: string };
      expect(json.text).toBe('Cafe Sol\n\n#21GiftsShop');
      expect(json).not.toHaveProperty('edits');
      expect((await messages.getById(SHOP_ID))?.eventId).toBe(EVENT_ID);
      const edits = await messages.listEdits(SHOP_ID);
      expect(edits).toHaveLength(1);
      expect(edits[0]).toMatchObject({
        field: 'text',
        before: 'Cafe\n\n#21GiftsShop',
        after: 'Cafe Sol\n\n#21GiftsShop',
        actorId: 'acc',
      });
    }
  });

  it('does not append history when the text is unchanged, including an existing tag', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const res = await patchText(auth, SHOP_ID, { text: 'Cafe\n\n#21GiftsShop' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe('Cafe\n\n#21GiftsShop');
    expect(await messages.listEdits(SHOP_ID)).toEqual([]);
  });

  it('does not append history when the client omits the shop tag', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const res = await patchText(auth, SHOP_ID, { text: 'Cafe' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe('Cafe\n\n#21GiftsShop');
    expect(await messages.listEdits(SHOP_ID)).toEqual([]);
  });

  it('returns 400 when a pinned shop description is too short', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages, {
      place: {
        lat: 47.1,
        lng: 8.5,
        label: 'Stall',
        address: {
          street: 'Bahnhofstrasse',
          houseNumber: '1',
          postalCode: '8001',
          city: 'Zürich',
          country: 'CH',
        },
      },
    });
    const res = await patchText(auth, SHOP_ID, { text: 'Cafe Sol' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Shop description must be 20 to 1000 characters and longer than the shop name',
    });
    expect((await messages.getById(SHOP_ID))?.text).toBe('Cafe\n\n#21GiftsShop');
  });

  it('returns 400 when an unchanged description is too short for a complete pin', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages, {
      place: {
        lat: 47.1,
        lng: 8.5,
        label: 'Stall',
        address: {
          street: 'Bahnhofstrasse',
          houseNumber: '1',
          postalCode: '8001',
          city: 'Zürich',
          country: 'CH',
        },
      },
    });
    const res = await patchText(auth, SHOP_ID, { text: 'Cafe\n\n#21GiftsShop' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Shop description must be 20 to 1000 characters and longer than the shop name',
    });
    expect((await messages.getById(SHOP_ID))?.text).toBe('Cafe\n\n#21GiftsShop');
    expect(await messages.listEdits(SHOP_ID)).toEqual([]);
  });

  it('lets a short shop text stay when the note has no pin', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const res = await patchText(auth, SHOP_ID, { text: 'Cafe Sol' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe('Cafe Sol\n\n#21GiftsShop');
  });

  it('lets a short shop text stay when the stored place is incomplete', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    await messages.setPlace(SHOP_ID, {
      lat: 47.1,
      lng: 8.5,
      label: 'Neighborhood Espresso House',
      address: null,
    });
    const res = await patchText(auth, SHOP_ID, { text: 'Cafe Sol' }, messages);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe('Cafe Sol\n\n#21GiftsShop');
  });

  it('returns 400 when the store rejects the shop pair after the route has accepted the pin', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const pairError =
      'Shop description must be 20 to 1000 characters and longer than the shop name';
    messages.updateText = () => Promise.resolve(pairError);
    const res = await patchText(auth, SHOP_ID, { text: 'Cafe Sol' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: pairError });
    expect((await messages.getById(SHOP_ID))?.text).toBe('Cafe\n\n#21GiftsShop');
    expect(await messages.listEdits(SHOP_ID)).toEqual([]);
  });

  it('returns 400 when a pinned shop description is not longer than the name', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages, {
      place: {
        lat: 47.1,
        lng: 8.5,
        label: 'Neighborhood Espresso House',
        address: {
          street: 'Bahnhofstrasse',
          houseNumber: '1',
          postalCode: '8001',
          city: 'Zürich',
          country: 'CH',
        },
      },
    });
    const res = await patchText(auth, SHOP_ID, { text: 'Coffee roasted on site.' }, messages);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Shop description must be 20 to 1000 characters and longer than the shop name',
    });
    expect((await messages.getById(SHOP_ID))?.text).toBe('Cafe\n\n#21GiftsShop');
  });

  it('queues the place push of a listed shop on a text write and not on an identical replay', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages, {
      shopAccount: { id: 'shop-acc', username: 'shopkeep', name: 'Shop Name' },
      place: {
        lat: 47.1,
        lng: 8.5,
        label: 'Stall',
        address: {
          street: 'Bahnhofstrasse',
          houseNumber: '1',
          postalCode: '8001',
          city: 'Zürich',
          country: 'CH',
        },
      },
    });
    const shops = new InMemoryShopIdentityStore(messages);
    const app = mount(auth, messages, {
      shopIdentities: shops,
      shopKek: new Uint8Array(32).fill(9),
    });
    const write = (): Promise<Response> =>
      Promise.resolve(
        app.request('/messages/' + SHOP_ID + '/text', {
          method: 'PATCH',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({
            text: 'Coffee roasted on site and served at the bar every morning.',
          }),
        }),
      );
    // The short stored text was not listed; the write lists the shop.
    expect(await shops.listAll()).toEqual([]);
    expect((await write()).status).toBe(200);
    expect(await shops.getByMessageId(SHOP_ID)).toMatchObject({
      ocpPlacePending: true,
      ocpPlaceGeneration: 1,
    });
    // The same text again changes nothing, so nothing new is queued.
    expect((await write()).status).toBe(200);
    expect((await shops.getByMessageId(SHOP_ID))?.ocpPlaceGeneration).toBe(1);
  });

  it('edits an external shop note and a note whose author account is gone', async () => {
    const auth = await staffStore('Ada');
    const external = new InMemoryMessageStore();
    await shopNote(external, { accountId: null, authorPubkey: 'ab'.repeat(32) });
    const same = await patchText(auth, SHOP_ID, { text: 'Cafe\n\n#21GiftsShop' }, external);
    expect(same.status).toBe(200);
    expect((await same.json()) as { role?: string }).not.toHaveProperty('role');
    const changed = await patchText(auth, SHOP_ID, { text: 'Cafe Sol' }, external);
    expect(changed.status).toBe(200);
    expect((await changed.json()) as { role?: string }).not.toHaveProperty('role');

    const gone = new InMemoryMessageStore();
    await shopNote(gone, { accountId: 'gone' });
    const untouched = await patchText(auth, SHOP_ID, { text: 'Cafe\n\n#21GiftsShop' }, gone);
    expect(untouched.status).toBe(200);
    expect(((await untouched.json()) as { role: string }).role).toBe('basis');
    const renamed = await patchText(auth, SHOP_ID, { text: 'Cafe Sol' }, gone);
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { role: string }).role).toBe('basis');
  });

  it('stores only the shop tag for a photo-only or video-only note', async () => {
    const auth = await staffStore('Ada');
    const seeded = {
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Cafe\n\n#21GiftsShop',
      createdAt: new Date(now()),
      ...unsignedNostrDefaults(),
      eventId: EVENT_ID,
    };
    const photos = new InMemoryMessageStore([{ ...seeded, hasPhoto: true, hasVideo: false }]);
    const photo = await patchText(auth, SHOP_ID, { text: '' }, photos);
    expect(photo.status).toBe(200);
    expect((await photos.getById(SHOP_ID))?.text).toBe('#21GiftsShop');
    const videos = new InMemoryMessageStore([{ ...seeded, hasPhoto: false, hasVideo: true }]);
    const video = await patchText(auth, SHOP_ID, { text: '' }, videos);
    expect(video.status).toBe(200);
    expect((await videos.getById(SHOP_ID))?.text).toBe('#21GiftsShop');
  });

  it('returns 404 when updateText misses and 503 when the store throws', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const row = await messages.getById(SHOP_ID);
    if (row === undefined) {
      throw new Error('expected shop');
    }
    const missing = await mount(
      auth,
      throwingStore({
        getById: async () => row,
        updateText: async () => undefined,
      }),
    ).request('/messages/' + SHOP_ID + '/text', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Next' }),
    });
    expect(missing.status).toBe(404);
    warn.mockClear();
    const failed = await mount(
      auth,
      throwingStore({
        getById: async () => row,
        updateText: async () => {
          throw new Error('boom');
        },
      }),
    ).request('/messages/' + SHOP_ID + '/text', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Next' }),
    });
    expect(failed.status).toBe(503);
    expect(parsedEvents(warn).some((event) => event['event'] === 'messages.text.failed')).toBe(
      true,
    );
    const seen: unknown[][] = [];
    const historyFailed = await mount(
      auth,
      throwingStore({
        getById: async () => ({ ...row, text: 'Cafe\n\n#21GiftsShop' }),
        updateText: async (...args: unknown[]) => {
          seen.push(args);
          throw new Error('boom');
        },
        appendEdit: async () => {
          throw new Error('append should not run');
        },
      }),
    ).request('/messages/' + SHOP_ID + '/text', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Next' }),
    });
    expect(historyFailed.status).toBe(503);
    expect(seen[0]?.[2]).toMatchObject({ field: 'text', before: row.text });
    let reads = 0;
    const gone = await mount(
      auth,
      throwingStore({
        getById: async () => {
          reads += 1;
          return reads === 1 ? row : undefined;
        },
        updateText: async () => row,
        appendEdit: async () => undefined,
      }),
    ).request('/messages/' + SHOP_ID + '/text', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Next' }),
    });
    expect(gone.status).toBe(404);
  });

  function patchPhotos(
    auth: InMemoryAuthStore,
    id: string,
    body: unknown,
    messages: InMemoryMessageStore = new InMemoryMessageStore(),
    headers: Record<string, string> = AUTH,
  ) {
    return mount(auth, messages).request('/messages/' + id + '/photos', {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('replaces shop stills and writes no edit history', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await messages.create(
      {
        id: SHOP_ID,
        accountId: 'acc',
        name: 'Ada',
        text: 'Cafe\n\n#21GiftsShop',
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        eventId: EVENT_ID,
        sats: 21,
      },
      undefined,
      { contentType: 'video/mp4', bytes: new Uint8Array([1, 2, 3]) },
    );
    const res = await patchPhotos(
      auth,
      SHOP_ID,
      {
        photos: [
          { contentType: 'image/jpeg', data: JPEG_B64, takenAt: '2020-01-01T00:00:00+00:00' },
          { contentType: 'image/jpeg', data: JPEG_B64 },
        ],
      },
      messages,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hasPhoto: boolean; photoCount: number; hasVideo: boolean };
    expect(body.hasPhoto).toBe(true);
    expect(body.photoCount).toBe(2);
    expect(body.hasVideo).toBe(true);
    expect(await messages.listEdits(SHOP_ID)).toEqual([]);
    const cleared = await patchPhotos(auth, SHOP_ID, { photos: [] }, messages);
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as { hasPhoto: boolean; hasVideo: boolean };
    expect(clearedBody.hasPhoto).toBe(false);
    expect(clearedBody.hasVideo).toBe(true);

    const external = new InMemoryMessageStore();
    await shopNote(external, { accountId: null, authorPubkey: 'ab'.repeat(32) });
    const externalRes = await patchPhotos(auth, SHOP_ID, { photos: [] }, external);
    expect(externalRes.status).toBe(200);
    expect((await externalRes.json()) as { role?: string }).not.toHaveProperty('role');

    const gone = new InMemoryMessageStore();
    await shopNote(gone, { accountId: 'gone' });
    const goneRes = await patchPhotos(auth, SHOP_ID, { photos: [] }, gone);
    expect(goneRes.status).toBe(200);
    expect(((await goneRes.json()) as { role: string }).role).toBe('basis');
  });

  it('rejects a bad photo body, a reply, a hidden note, and a non-shop note', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    expect((await patchPhotos(auth, 'nope', { photos: [] }, messages)).status).toBe(404);
    expect((await patchPhotos(auth, SHOP_ID, {}, messages)).status).toBe(400);
    expect((await patchPhotos(auth, SHOP_ID, { photos: 'x' }, messages)).status).toBe(400);
    expect(
      (await patchPhotos(auth, SHOP_ID, { photos: [{ contentType: 1, data: 2 }] }, messages))
        .status,
    ).toBe(400);
    expect(
      (
        await patchPhotos(
          auth,
          SHOP_ID,
          { photos: [{ contentType: 'image/jpeg', data: 'not-a-photo' }] },
          messages,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await patchPhotos(auth, SHOP_ID, {
          photos: Array.from({ length: 11 }, () => ({
            contentType: 'image/jpeg',
            data: JPEG_B64,
          })),
        })
      ).status,
    ).toBe(400);
    const missingPhoto = await patchPhotos(
      auth,
      '11111111-1111-4111-8111-111111111111',
      { photos: [{ contentType: 'image/jpeg', data: 'not-a-photo' }] },
      messages,
    );
    expect(missingPhoto.status).toBe(400);
    expect(await missingPhoto.json()).toEqual({
      error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB',
    });
    await messages.create({
      id: REPLY_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Reply #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: SHOP_ID,
    });
    const reply = await patchPhotos(auth, REPLY_ID, { photos: [] }, messages);
    expect(reply.status).toBe(400);
    expect(await reply.json()).toEqual({ error: 'A reply cannot be edited' });
    await messages.markDeleted(SHOP_ID, new Date(now()), 'acc');
    const hiddenPhoto = await patchPhotos(
      auth,
      SHOP_ID,
      { photos: [{ contentType: 'image/jpeg', data: 'not-a-photo' }] },
      messages,
    );
    expect(hiddenPhoto.status).toBe(400);
    expect(await hiddenPhoto.json()).toEqual({
      error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB',
    });
    expect((await patchPhotos(auth, SHOP_ID, { photos: [] }, messages)).status).toBe(404);
    await messages.create({
      id: PLAIN_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Hello',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const plain = await patchPhotos(auth, PLAIN_ID, { photos: [] }, messages);
    expect(plain.status).toBe(400);
    expect(await plain.json()).toEqual({ error: 'Only a shop note can be edited' });
    expect(
      (
        await mount(await namedStore('Ada'), messages).request('/messages/' + SHOP_ID + '/photos', {
          method: 'PATCH',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ photos: [] }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await mount(auth, messages).request('/messages/' + SHOP_ID + '/photos', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ photos: [] }),
        })
      ).status,
    ).toBe(401);
  });

  it('returns 404 when replacePhotos misses and 503 when it throws', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    vi.spyOn(messages, 'replacePhotos').mockResolvedValueOnce(undefined);
    expect((await patchPhotos(auth, SHOP_ID, { photos: [] }, messages)).status).toBe(404);
    vi.spyOn(messages, 'replacePhotos').mockRejectedValueOnce(new Error('boom'));
    warn.mockClear();
    expect((await patchPhotos(auth, SHOP_ID, { photos: [] }, messages)).status).toBe(503);
    expect(parsedEvents(warn).some((event) => event['event'] === 'messages.photos.failed')).toBe(
      true,
    );
  });

  it('lists history newest first for staff, including a hidden shop note', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    const empty = await mount(auth, messages).request('/messages/' + SHOP_ID + '/edits', {
      headers: AUTH,
    });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ edits: [] });
    await messages.appendEdit({
      id: '11111111-1111-4111-8111-111111111112',
      messageId: SHOP_ID,
      actorId: 'acc',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      field: 'place',
      before: null,
      after: { lat: 1, lng: 2, label: 'Stall' },
    });
    await messages.appendEdit({
      id: '11111111-1111-4111-8111-111111111113',
      messageId: SHOP_ID,
      actorId: 'missing-actor',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
      field: 'shop_account',
      before: null,
      after: { id: 's', username: 'luna', name: 'Luna' },
    });
    const listed = await mount(auth, messages).request('/messages/' + SHOP_ID + '/edits', {
      headers: AUTH,
    });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      edits: [
        {
          id: '11111111-1111-4111-8111-111111111113',
          createdAt: '2026-08-02T00:00:00.000Z',
          field: 'shopAccount',
          before: null,
          after: { id: 's', username: 'luna', name: 'Luna' },
          actor: { id: 'missing-actor', name: null, role: null },
        },
        {
          id: '11111111-1111-4111-8111-111111111112',
          createdAt: '2026-08-01T00:00:00.000Z',
          field: 'place',
          before: null,
          after: { lat: 1, lng: 2, label: 'Stall' },
          actor: { id: 'acc', name: 'Ada', role: 'moderator' },
        },
      ],
    });
    await messages.markDeleted(SHOP_ID, new Date(now()), 'acc');
    const hidden = await mount(auth, messages).request('/messages/' + SHOP_ID + '/edits', {
      headers: AUTH,
    });
    expect(hidden.status).toBe(200);
    expect(((await hidden.json()) as { edits: unknown[] }).edits).toHaveLength(2);
    await messages.create({
      id: PLAIN_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Hello',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    const plain = await mount(auth, messages).request('/messages/' + PLAIN_ID + '/edits', {
      headers: AUTH,
    });
    expect(plain.status).toBe(404);
    const bad = await mount(auth, messages).request('/messages/nope/edits', { headers: AUTH });
    expect(bad.status).toBe(404);
  });

  it('returns 404 for a reply history read and 503 when listing throws', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages);
    await messages.create({
      id: REPLY_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Reply #21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: SHOP_ID,
    });
    const reply = await mount(auth, messages).request('/messages/' + REPLY_ID + '/edits', {
      headers: AUTH,
    });
    expect(reply.status).toBe(404);
    const row = await messages.getById(SHOP_ID);
    if (row === undefined) {
      throw new Error('expected shop');
    }
    warn.mockClear();
    const failed = await mount(
      auth,
      throwingStore({
        getById: async () => row,
        listEdits: async () => {
          throw new Error('boom');
        },
      }),
    ).request('/messages/' + SHOP_ID + '/edits', { headers: AUTH });
    expect(failed.status).toBe(503);
    expect(parsedEvents(warn).some((event) => event['event'] === 'messages.edits.failed')).toBe(
      true,
    );
  });

  it('records a place or shop-account change once and skips an identical save', async () => {
    const auth = await staffStore('Ada');
    const messages = new InMemoryMessageStore();
    await shopNote(messages, {
      text: 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop',
    });
    const pin = {
      lat: 47.1,
      lng: 8.5,
      label: 'Stall',
      address: {
        street: 'Bahnhofstrasse',
        houseNumber: '1',
        postalCode: '8001',
        city: 'Zürich',
        country: 'CH',
      },
    };
    const setPlace = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: pin }),
    });
    expect(setPlace.status).toBe(200);
    const samePlace = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: pin }),
    });
    expect(samePlace.status).toBe(200);
    expect(await messages.listEdits(SHOP_ID)).toHaveLength(1);
    const clearPlace = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: null }),
    });
    expect(clearPlace.status).toBe(400);
    expect(await clearPlace.json()).toEqual({ error: 'Shop name is required' });
    const clearAgain = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: null }),
    });
    expect(clearAgain.status).toBe(400);
    expect((await messages.getById(SHOP_ID))?.place).toEqual(pin);
    const kiosk = { ...pin, lat: 47.2, label: 'Kiosk' };
    const renamePlace = await mount(auth, messages).request('/messages/' + SHOP_ID + '/place', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ place: kiosk }),
    });
    expect(renamePlace.status).toBe(200);
    expect(
      (await messages.listEdits(SHOP_ID))
        .map((row) => row.field)
        .slice()
        .sort(),
    ).toEqual(['place', 'place']);

    await auth.createAccount({
      id: 'shop-acc',
      linkingKey: null,
      role: 'basis',
      name: 'Luna',
      username: 'luna',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'c'.repeat(64),
      createdAt: 2_000_000,
      rulesAgreedAt: null,
    });
    const setAccount = await mount(auth, messages).request(
      '/messages/' + SHOP_ID + '/shop-account',
      {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'luna' }),
      },
    );
    expect(setAccount.status).toBe(200);
    const sameAccount = await mount(auth, messages).request(
      '/messages/' + SHOP_ID + '/shop-account',
      {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'luna' }),
      },
    );
    expect(sameAccount.status).toBe(200);
    const luna = await auth.getAccount('shop-acc');
    expect(luna).toBeDefined();
    await auth.updateAccount({ ...luna!, name: 'Cafe Luna' });
    const renamed = await mount(auth, messages).request('/messages/' + SHOP_ID + '/shop-account', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'luna' }),
    });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { shopAccount?: { name?: string } }).shopAccount?.name).toBe(
      'Cafe Luna',
    );
    expect(
      (await messages.listEdits(SHOP_ID)).filter((row) => row.field === 'shop_account'),
    ).toHaveLength(1);
    const clearAccount = await mount(auth, messages).request(
      '/messages/' + SHOP_ID + '/shop-account',
      {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ username: null }),
      },
    );
    expect(clearAccount.status).toBe(400);
    expect(await clearAccount.json()).toEqual({ error: 'A shop note needs a shop account' });
    const clearAccountAgain = await mount(auth, messages).request(
      '/messages/' + SHOP_ID + '/shop-account',
      {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ username: null }),
      },
    );
    expect(clearAccountAgain.status).toBe(400);
    expect((await messages.getById(SHOP_ID))?.shopAccount?.username).toBe('luna');
    expect(
      (await messages.listEdits(SHOP_ID))
        .map((row) => row.field)
        .slice()
        .sort(),
    ).toEqual(['place', 'place', 'shop_account']);
  });
});

describe('wallet-backed receiving on POST /messages/:id/invoice', () => {
  const NOTE = '33333333-3333-4333-8333-333333333333';
  const kek = parseNostrKek('11'.repeat(32));

  async function walletSetup(options: {
    lnurlServer: boolean;
    spark: boolean;
    authorId?: string;
    pr?: string;
  }): Promise<{
    app: Hono;
    messageStore: InMemoryMessageStore;
    seen: SeenRequest[];
  }> {
    const authStore = await namedStore('Ada');
    await ensureAccountNostrKey(authStore, 'acc', kek);
    await createWalletAccount(authStore, 'wal', 'wally');
    await ensureAccountNostrKey(authStore, 'wal', kek);
    if (options.authorId === 'plain' || options.authorId === 'plat-plain') {
      await authStore.createAccount({
        id: options.authorId,
        linkingKey: null,
        role: 'verified',
        name: 'Plain',
        username: options.authorId === 'plain' ? 'plain' : 'gifts',
        forumLawsDismissed: false,
        location: null,
        viewKey: 'c'.repeat(64),
        createdAt: 1,
        rulesAgreedAt: 1,
        isPlatform: options.authorId === 'plat-plain',
      });
      await ensureAccountNostrKey(authStore, options.authorId, kek);
    }
    if (options.authorId === 'plat') {
      await authStore.createAccount({
        id: 'plat',
        linkingKey: null,
        role: 'basis',
        name: '21.gifts',
        username: 'gifts',
        forumLawsDismissed: false,
        location: null,
        viewKey: 'd'.repeat(64),
        createdAt: 1,
        rulesAgreedAt: 1,
        isPlatform: true,
        profileMessageId: NOTE,
        walletRequired: true,
      });
      await verifyWallet(authStore, 'plat');
      await ensureAccountNostrKey(authStore, 'plat', kek);
    }
    const messageStore = new InMemoryMessageStore();
    await messageStore.create({
      id: NOTE,
      accountId: options.authorId ?? 'wal',
      name: 'wally',
      text: 'hi',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      eventId: 'ee'.repeat(32),
    });
    const { fetchImpl, seen } = walletLnurlFetch(
      options.authorId === 'plat' ? 'gifts' : 'wally',
      options.pr,
    );
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: new InvoiceRateLimiter(),
        ...(options.lnurlServer ? { lnurlServer: LNURL_SERVER } : {}),
        ...(options.spark ? { sparkInvoices: new InMemorySparkInvoiceStore() } : {}),
      }),
    );
    return { app, messageStore, seen };
  }

  async function pay(app: Hono): Promise<Response> {
    return app.request(`/messages/${NOTE}/invoice`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 21 }),
    });
  }

  it('resolves a wallet author internally and returns a Spark invoice', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app, messageStore, seen } = await walletSetup({ lnurlServer: true, spark: true });
      const res = await pay(app);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { pr: string; amountSats: number; sparkInvoice: string };
      expect(body.pr).toBe(BOLT11);
      expect(body.amountSats).toBe(21);
      expect(body.sparkInvoice.startsWith('spark1')).toBe(true);
      expect(allInternal(seen)).toBe(true);
      expect(seen[0]?.url).toBe(`${LNURL_SERVER.baseUrl}/.well-known/lnurlp/wally`);
      const callback = new URL(seen[1]?.url ?? '');
      expect(`${callback.origin}${callback.pathname}`).toBe(
        `${LNURL_SERVER.baseUrl}/lnurlp/wally/invoice`,
      );
      expect(callback.searchParams.get('amount')).toBe('21000');
      expect(callback.searchParams.get('nostr')).toBeTruthy();
      const attempt = (await messageStore.listInvoiceAttempts(5))[0];
      expect(attempt?.lightningAddress).toBe('wally@example.test');
      expect(attempt?.paymentHash).toBe(BOLT11_PAYMENT_HASH);
    } finally {
      nip57.mockRestore();
    }
  });

  it('returns sparkInvoice null when free payments are off', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app, seen } = await walletSetup({ lnurlServer: true, spark: false });
      const res = await pay(app);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ pr: BOLT11, amountSats: 21, sparkInvoice: null });
      expect(allInternal(seen)).toBe(true);
    } finally {
      nip57.mockRestore();
    }
  });

  it('returns sparkInvoice null when pr is for another amount', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app } = await walletSetup({ lnurlServer: true, spark: true, pr: BOLT11_250K });
      const res = await pay(app);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ pr: BOLT11_250K, amountSats: 21, sparkInvoice: null });
    } finally {
      nip57.mockRestore();
    }
  });

  it('cannot pay a wallet-only author when the LNURL server is off', async () => {
    const { app, seen } = await walletSetup({ lnurlServer: false, spark: false });
    const res = await pay(app);
    expect(res.status).toBe(400);
    expect(seen).toEqual([]);
  });

  it('rejects a note whose author account is gone', async () => {
    const { app } = await walletSetup({ lnurlServer: true, spark: true, authorId: 'ghost' });
    const res = await pay(app);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This message cannot be paid yet',
      code: 'cannot_receive',
    });
  });

  it('marks a wallet-only author payable only when the LNURL server is on', async () => {
    for (const lnurlServer of [true, false]) {
      const { app } = await walletSetup({ lnurlServer, spark: false });
      const res = await app.request(`/messages/${NOTE}`, { headers: AUTH });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { payable: boolean }).payable).toBe(lnurlServer);
    }
  });

  it('names at least one relay the api reads in every zap request', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app, seen } = await walletSetup({ lnurlServer: true, spark: false });
      expect((await pay(app)).status).toBe(200);
      const callback = new URL(seen[1]?.url ?? '');
      const zapRequest = JSON.parse(callback.searchParams.get('nostr') ?? '{}') as {
        tags: string[][];
      };
      const relays = zapRequest.tags.find((tag) => tag[0] === 'relays')?.slice(1) ?? [];
      const read = resolveZapRelays(process.env);
      expect(relays.length).toBeGreaterThan(0);
      for (const relay of relays) {
        expect(read).toContain(relay);
      }
    } finally {
      nip57.mockRestore();
    }
  });

  it('cannot pay an author without a verified wallet', async () => {
    const { app, seen } = await walletSetup({ lnurlServer: true, spark: true, authorId: 'plain' });
    const res = await pay(app);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This message cannot be paid yet',
      code: 'cannot_receive',
    });
    expect(seen).toEqual([]);
  });

  it('fetches the posting fee from the platform wallet internally', async () => {
    const bolt11 = await import('@/lib/bolt11');
    const nip57 = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      const { app, messageStore, seen } = await walletSetup({
        lnurlServer: true,
        spark: false,
        authorId: 'plat',
      });
      const res = await app.request(`/messages/${NOTE}/invoice`, {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ sats: 1, text: 'my post' }),
      });
      expect(res.status).toBe(200);
      expect(allInternal(seen)).toBe(true);
      expect(seen[0]?.url).toBe(`${LNURL_SERVER.baseUrl}/.well-known/lnurlp/gifts`);
      const attempt = (await messageStore.listInvoiceAttempts(5))[0];
      expect(attempt?.lightningAddress).toBe('gifts@example.test');
    } finally {
      nip57.mockRestore();
    }
  });

  it('cannot take a posting fee when the platform has no verified wallet', async () => {
    const { app, seen } = await walletSetup({
      lnurlServer: true,
      spark: false,
      authorId: 'plat-plain',
    });
    const res = await app.request(`/messages/${NOTE}/invoice`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ sats: 1, text: 'my post' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This message cannot be paid yet',
      code: 'cannot_receive',
    });
    expect(seen).toEqual([]);
  });
});

describe('heart invoices on POST /messages/:id/invoice', () => {
  const NOTE_A = '44444444-4444-4444-8444-444444444444';
  const NOTE_B = '55555555-5555-4555-8555-555555555555';
  const kek = parseNostrKek('11'.repeat(32));

  /** Spark store whose issue always throws (issue failure). */
  class FailingSparkInvoiceStore extends InMemorySparkInvoiceStore {
    override issue(): Promise<string> {
      return Promise.reject(new Error('spark store down'));
    }
  }

  async function heartSetup(options: {
    sparkInvoices?: InMemorySparkInvoiceStore;
    invoiceLimiter?: InvoiceRateLimiter;
    heartLimiter?: HeartRateLimiter;
    payer?: Partial<Account>;
  }): Promise<{ app: Hono; messageStore: InMemoryMessageStore; lnurlCalls: () => number }> {
    const authStore = await namedStore('Ada');
    if (options.payer !== undefined) {
      const payer = await authStore.getAccount('acc');
      if (payer === undefined) {
        throw new Error('expected account');
      }
      await authStore.updateAccount({ ...payer, ...options.payer });
    }
    await ensureAccountNostrKey(authStore, 'acc', kek);
    await createWalletAccount(authStore, 'wal', 'wally');
    await ensureAccountNostrKey(authStore, 'wal', kek);
    const messageStore = new InMemoryMessageStore();
    for (const [id, eventId] of [
      [NOTE_A, 'ee'.repeat(32)],
      [NOTE_B, 'ef'.repeat(32)],
    ] as const) {
      await messageStore.create({
        id,
        accountId: 'wal',
        name: 'wally',
        text: `note ${id}`,
        createdAt: new Date(now()),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
        eventId,
      });
    }
    let calls = 0;
    const wallet = walletLnurlFetch('wally');
    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      calls += 1;
      const url = new URL(String(input));
      if (url.pathname.endsWith('/invoice')) {
        // One distinct BOLT11 per mint, carrying the requested msat amount.
        return Response.json({ pr: `lnbc-test-${url.searchParams.get('amount')}-${calls}` });
      }
      return wallet.fetchImpl(input, init);
    };
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messageStore,
        authStore,
        now,
        nostrKek: kek,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        postLimiter: new PostRateLimiter(),
        replyLimiter: new PostRateLimiter(REPLY_POST_CAPS),
        invoiceLimiter: options.invoiceLimiter ?? new InvoiceRateLimiter(),
        heartLimiter: options.heartLimiter ?? new HeartRateLimiter(),
        ...(options.sparkInvoices === undefined ? {} : { sparkInvoices: options.sparkInvoices }),
      }),
    );
    return { app, messageStore, lnurlCalls: () => calls };
  }

  async function send(app: Hono, note: string, body: Record<string, unknown>): Promise<Response> {
    return app.request(`/messages/${note}/invoice`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function withMintedInvoices<T>(run: () => Promise<T>): Promise<T> {
    const bolt11 = await import('@/lib/bolt11');
    const inspectSpy = vi.spyOn(bolt11, 'inspectBolt11').mockImplementation((pr: string) => {
      const amountMsat = Number(pr.split('-')[2]);
      return {
        paymentHash: createHash('sha256').update(pr).digest('hex'),
        amountMsat,
        description: null,
        descriptionHash: 'bb'.repeat(32),
        expirySeconds: 86400,
      };
    });
    const nip57Spy = vi.spyOn(bolt11, 'isNip57Invoice').mockReturnValue(true);
    try {
      return await run();
    } finally {
      inspectSpy.mockRestore();
      nip57Spy.mockRestore();
    }
  }

  it('refuses a heart with 503 HEART_UNAVAILABLE before LNURL when free payments are off', async () => {
    const invoiceLimiter = new InvoiceRateLimiter();
    const heartLimiter = new HeartRateLimiter();
    const allowGift = vi.spyOn(invoiceLimiter, 'allow');
    const allowHeart = vi.spyOn(heartLimiter, 'allow');
    const { app, messageStore, lnurlCalls } = await heartSetup({ invoiceLimiter, heartLimiter });
    const res = await send(app, NOTE_A, { sats: 1, heart: true });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'HEART_UNAVAILABLE' });
    expect(lnurlCalls()).toBe(0);
    expect(allowGift).not.toHaveBeenCalled();
    expect(allowHeart).not.toHaveBeenCalled();
    const attempts = await messageStore.listInvoiceAttempts(10);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.result).toBe('heart_unavailable');
    expect(attempts[0]?.httpStatus).toBe(503);
    expect(attempts[0]?.heart).toBe(true);
    expect(attempts[0]?.pr).toBeNull();
    expect(attempts[0]?.lightningAddress).toBe('wally@example.test');
  });

  it('refuses a heart without returning pr when the Spark invoice cannot be issued', async () => {
    await withMintedInvoices(async () => {
      const { app, messageStore } = await heartSetup({
        sparkInvoices: new FailingSparkInvoiceStore(),
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const res = await send(app, NOTE_A, { sats: 1, heart: true });
      warn.mockRestore();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'HEART_UNAVAILABLE' });
      const attempts = await messageStore.listInvoiceAttempts(10);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.result).toBe('heart_unavailable');
      expect(attempts[0]?.pr).toBeNull();
      expect(attempts[0]?.paymentHash).toBeNull();
      expect(attempts[0]?.zapRequest).not.toBeNull();
    });
  });

  it('keeps the Lightning fallback for a normal gift when the Spark invoice cannot be issued', async () => {
    await withMintedInvoices(async () => {
      const { app, messageStore } = await heartSetup({
        sparkInvoices: new FailingSparkInvoiceStore(),
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const res = await send(app, NOTE_A, { sats: 21 });
      warn.mockRestore();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { pr: string; sparkInvoice: string | null };
      expect(body.pr.startsWith('lnbc-test-21000-')).toBe(true);
      expect(body.sparkInvoice).toBeNull();
      expect((await messageStore.listInvoiceAttempts(10))[0]?.result).toBe('ok');
    });
  });

  it('keeps the heart and gift budgets independent of each other', async () => {
    await withMintedInvoices(async () => {
      const { app } = await heartSetup({ sparkInvoices: new InMemorySparkInvoiceStore() });
      // A gift uses its 1 per second burst; a heart right after is still allowed.
      expect((await send(app, NOTE_A, { sats: 21 })).status).toBe(200);
      const heart = await send(app, NOTE_A, { sats: 1, heart: true });
      expect(heart.status).toBe(200);
      const heartBody = (await heart.json()) as { pr: string; sparkInvoice: string };
      expect(heartBody.sparkInvoice.startsWith('spark1')).toBe(true);
      // The gift budget is spent, so the next gift is limited; hearts still pass on another note.
      expect((await send(app, NOTE_B, { sats: 21 })).status).toBe(429);
      expect((await send(app, NOTE_B, { sats: 1, heart: true })).status).toBe(200);
    });
  });

  it('limits a second heart on the same note with 429 and a rate_limited heart row', async () => {
    await withMintedInvoices(async () => {
      const { app, messageStore } = await heartSetup({
        sparkInvoices: new InMemorySparkInvoiceStore(),
      });
      expect((await send(app, NOTE_A, { sats: 1, heart: true })).status).toBe(200);
      const again = await send(app, NOTE_A, { sats: 1, heart: true });
      expect(again.status).toBe(429);
      expect(again.headers.get('Retry-After')).toBe('1');
      expect(await again.json()).toEqual({ error: 'Too many payments' });
      const limited = (await messageStore.listInvoiceAttempts(10)).filter(
        (row) => row.result === 'rate_limited',
      );
      expect(limited).toHaveLength(1);
      expect(limited[0]?.heart).toBe(true);
      // The gift budget was never touched by the hearts.
      expect((await send(app, NOTE_A, { sats: 21 })).status).toBe(200);
    });
  });

  it('answers Retry-After 1 for a gift refused by the burst window and 10 for the hour cap', async () => {
    await withMintedInvoices(async () => {
      const invoiceLimiter = new InvoiceRateLimiter();
      const { app } = await heartSetup({ invoiceLimiter });
      expect((await send(app, NOTE_A, { sats: 21 })).status).toBe(200);
      const burst = await send(app, NOTE_B, { sats: 21 });
      expect(burst.status).toBe(429);
      expect(burst.headers.get('Retry-After')).toBe('1');
      vi.spyOn(invoiceLimiter, 'check').mockReturnValue('hour');
      const hour = await send(app, NOTE_B, { sats: 21 });
      expect(hour.status).toBe(429);
      expect(hour.headers.get('Retry-After')).toBe('10');
    });
  });

  it.each([
    ['founder', { role: 'founder' as const }],
    ['initiator', { role: 'initiator' as const }],
    ['software_developer', { role: 'software_developer' as const }],
  ])(
    'lets a %s mint gifts and hearts past every cap without recording them',
    async (_label, payer) => {
      await withMintedInvoices(async () => {
        const invoiceLimiter = new InvoiceRateLimiter();
        const heartLimiter = new HeartRateLimiter();
        const giftCheck = vi.spyOn(invoiceLimiter, 'check');
        const heartCheck = vi.spyOn(heartLimiter, 'check');
        const { app, messageStore } = await heartSetup({
          sparkInvoices: new InMemorySparkInvoiceStore(),
          invoiceLimiter,
          heartLimiter,
          payer,
        });
        for (let i = 0; i < 25; i += 1) {
          expect((await send(app, NOTE_A, { sats: 21 })).status).toBe(200);
          expect((await send(app, NOTE_A, { sats: 1, heart: true })).status).toBe(200);
        }
        expect(giftCheck).not.toHaveBeenCalled();
        expect(heartCheck).not.toHaveBeenCalled();
        giftCheck.mockRestore();
        heartCheck.mockRestore();
        const attempts = await messageStore.listInvoiceAttempts(100);
        expect(attempts.filter((row) => row.result === 'rate_limited')).toHaveLength(0);
        // Nothing was recorded: the limiters still allow the account's first attempt.
        expect(invoiceLimiter.check('acc', now())).toBeNull();
        expect(heartLimiter.check('acc', NOTE_A, now())).toBeNull();
      });
    },
  );

  it.each(['basis', 'verified', 'moderator', 'fond'] as const)(
    'still limits gifts and hearts of a %s payer',
    async (role) => {
      await withMintedInvoices(async () => {
        const { app } = await heartSetup({
          sparkInvoices: new InMemorySparkInvoiceStore(),
          payer: { role },
        });
        expect((await send(app, NOTE_A, { sats: 21 })).status).toBe(200);
        expect((await send(app, NOTE_B, { sats: 21 })).status).toBe(429);
        expect((await send(app, NOTE_A, { sats: 1, heart: true })).status).toBe(200);
        expect((await send(app, NOTE_A, { sats: 1, heart: true })).status).toBe(429);
      });
    },
  );
});

describe('GET /messages/hidden and GET /messages/:id/edits with an operator token', () => {
  const SHOP_ID = '11111111-1111-4111-8111-111111111111';
  const TOKENS = { operatorLogin: OP_KEYS.operatorLogin };

  async function shopStore(): Promise<InMemoryMessageStore> {
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: SHOP_ID,
      accountId: 'acc',
      name: 'Ada',
      text: 'Cafe\n\n#21GiftsShop',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    return messages;
  }

  it('reads both staff logs with a read key token and no session', async () => {
    const token = OP_READ;
    const app = mount(new InMemoryAuthStore(), await shopStore(), TOKENS);
    const headers = { authorization: `Bearer ${token}` };
    const hidden = await app.request('/messages/hidden', { headers });
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toEqual({ messages: [] });
    const edits = await app.request('/messages/' + SHOP_ID + '/edits', { headers });
    expect(edits.status).toBe(200);
    expect(await edits.json()).toEqual({ edits: [] });
  });

  it('keeps the session gate for a wrong bearer and a basis session', async () => {
    const app = mount(await seededStore(), await shopStore(), TOKENS);
    for (const path of ['/messages/hidden', '/messages/' + SHOP_ID + '/edits']) {
      for (const bearer of ['op-other', 'e2e-debug-token']) {
        const wrong = await app.request(path, { headers: { authorization: `Bearer ${bearer}` } });
        expect(wrong.status).toBe(401);
      }
      const basis = await app.request(path, { headers: AUTH });
      expect(basis.status).toBe(403);
    }
  });
});

describe('shop identity hooks', () => {
  const now = (): number => 1_700_000_000_000;

  const AUTH = { authorization: 'Bearer tok', 'content-type': 'application/json' };

  const KEK = new Uint8Array(32).fill(7);

  const SHOP_ID = '11111111-1111-4111-8111-111111111111';

  const TEXT = 'Coffee roasted on site and served at the bar every morning.\n\n#21GiftsShop';

  const ADDRESS = {
    street: 'Bahnhofstrasse',
    houseNumber: '1',
    postalCode: '8001',
    city: 'Zürich',
    country: 'CH',
  };

  const PIN = { lat: 47.3, lng: 8.5, label: 'Cafe', address: ADDRESS };

  function account(overrides: Partial<Account>): Account {
    return {
      id: 'mod',
      linkingKey: null,
      role: 'moderator',
      name: 'Mo',
      username: 'mo',
      lightningAddress: null,
      lightningAddressVerified: false,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: 1,
      rulesAgreedAt: 1,
      ...overrides,
    } as Account;
  }

  async function authStore(): Promise<InMemoryAuthStore> {
    const auth = new InMemoryAuthStore();
    await auth.createAccount(account({}));
    await auth.createAccount(
      account({
        id: 'till',
        role: 'basis',
        name: 'Coffee',
        username: 'coffee',
        viewKey: 'b'.repeat(64),
      }),
    );
    await auth.createSession({ token: 'tok', accountId: 'mod', createdAt: now() });
    return auth;
  }

  function shopNote(overrides: Partial<MessageRow>): MessageRow {
    return {
      id: SHOP_ID,
      accountId: 'mod',
      name: 'Mo',
      text: TEXT,
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: PIN,
      shopAccount: { id: 'till', username: 'coffee', name: 'Coffee' },
      ...overrides,
    };
  }

  async function mount(
    row: MessageRow,
    identities?: ShopIdentityStore,
    kek: Uint8Array | null = KEK,
  ): Promise<{ app: Hono; messages: InMemoryMessageStore; shops: InMemoryShopIdentityStore }> {
    const messages = new InMemoryMessageStore();
    await messages.create(row);
    const shops = new InMemoryShopIdentityStore(messages);
    const app = new Hono().route(
      '/messages',
      messagesRoutes({
        store: messages,
        authStore: await authStore(),
        now,
        shopIdentities: identities ?? shops,
        ...(kek === null ? {} : { nostrKek: kek }),
      }),
    );
    return { app, messages, shops };
  }

  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  function logged(event: string): Array<Record<string, unknown>> {
    return warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line['event'] === event);
  }

  const failing = {
    ensureListed: () => Promise.reject(new Error('db down')),
  } as unknown as ShopIdentityStore;

  describe('shop key after a write that lists a shop', () => {
    const cases: Array<{
      name: string;
      row: Partial<MessageRow>;
      path: string;
      body: unknown;
    }> = [
      {
        name: 'PATCH /messages/:id/place',
        row: { place: null },
        path: `/messages/${SHOP_ID}/place`,
        body: { place: PIN },
      },
      {
        name: 'PATCH /messages/:id/shop-account',
        row: { shopAccount: null },
        path: `/messages/${SHOP_ID}/shop-account`,
        body: { username: 'coffee' },
      },
      {
        name: 'PATCH /messages/:id/text',
        row: { text: 'Tiny.\n\n#21GiftsShop' },
        path: `/messages/${SHOP_ID}/text`,
        body: { text: TEXT },
      },
    ];

    for (const testCase of cases) {
      it(`${testCase.name} creates the key and answers its npub`, async () => {
        const { app, shops } = await mount(shopNote(testCase.row));
        const res = await app.request(testCase.path, {
          method: 'PATCH',
          headers: AUTH,
          body: JSON.stringify(testCase.body),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { shopNpub: string | null };
        const identity = await shops.getByMessageId(SHOP_ID);
        expect(body.shopNpub).toBe(shopNpub(identity!));
      });

      it(`${testCase.name} logs shop.nostr_key.failed and still answers 200`, async () => {
        const { app } = await mount(shopNote(testCase.row), failing);
        const res = await app.request(testCase.path, {
          method: 'PATCH',
          headers: AUTH,
          body: JSON.stringify(testCase.body),
        });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { shopNpub: unknown }).shopNpub).toBeNull();
        expect(logged('shop.nostr_key.failed')).toEqual([
          expect.objectContaining({ messageId: SHOP_ID }),
        ]);
      });
    }

    it('answers shopNpub null when the write leaves the note unlisted', async () => {
      const { app, shops } = await mount(shopNote({ place: null, shopAccount: null }));
      const res = await app.request(`/messages/${SHOP_ID}/place`, {
        method: 'PATCH',
        headers: AUTH,
        body: JSON.stringify({ place: PIN }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { shopNpub: unknown }).shopNpub).toBeNull();
      expect(await shops.listAll()).toEqual([]);
    });

    it('creates no key without a KEK', async () => {
      const { app, shops } = await mount(shopNote({ place: null }), undefined, null);
      const res = await app.request(`/messages/${SHOP_ID}/place`, {
        method: 'PATCH',
        headers: AUTH,
        body: JSON.stringify({ place: PIN }),
      });
      expect(res.status).toBe(200);
      expect(await shops.listAll()).toEqual([]);
    });
  });

  describe('shopKek without nostrKek (memory boot)', () => {
    const SHOP_KEK = new Uint8Array(32).fill(9);

    it('messagesRoutes create the key with shopKek', async () => {
      const messages = new InMemoryMessageStore();
      await messages.create(shopNote({ place: null }));
      const shops = new InMemoryShopIdentityStore(messages);
      const app = new Hono().route(
        '/messages',
        messagesRoutes({
          store: messages,
          authStore: await authStore(),
          now,
          shopIdentities: shops,
          shopKek: SHOP_KEK,
        }),
      );
      const res = await app.request(`/messages/${SHOP_ID}/place`, {
        method: 'PATCH',
        headers: AUTH,
        body: JSON.stringify({ place: PIN }),
      });
      expect(res.status).toBe(200);
      const identity = await shops.getByMessageId(SHOP_ID);
      expect(((await res.json()) as { shopNpub: string }).shopNpub).toBe(shopNpub(identity!));
    });
  });
});

describe('separate top-level and reply limits on POST /messages', () => {
  const PARENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddd01';

  /** Named member `acc` with the given role, plus its own top-level note. */
  async function memberSetup(
    patch: Partial<Account>,
  ): Promise<{ authStore: InMemoryAuthStore; messages: InMemoryMessageStore }> {
    const authStore = await namedStore('Ada');
    const existing = await authStore.getAccount('acc');
    if (existing === undefined) {
      throw new Error('expected account');
    }
    await authStore.updateAccount({ ...existing, ...patch });
    const messages = new InMemoryMessageStore();
    await messages.create({
      id: PARENT,
      accountId: 'acc',
      name: 'Ada',
      text: 'own note',
      createdAt: new Date(now()),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    return { authStore, messages };
  }

  function post(app: Hono, body: Record<string, unknown>): Promise<Response> {
    return Promise.resolve(
      app.request('/messages', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  }

  it('does not let a reply consume the top-level budget, nor the other way round', async () => {
    const { authStore, messages } = await memberSetup({ role: 'moderator' });
    const app = mount(authStore, messages);
    expect((await post(app, { text: 'top one' })).status).toBe(200);
    // Same instant: the reply has its own burst slot.
    expect((await post(app, { text: 'reply one', inReplyTo: PARENT })).status).toBe(200);
    const top = await post(app, { text: 'top two' });
    expect(top.status).toBe(429);
    expect(top.headers.get('Retry-After')).toBe('1');
    expect(await top.json()).toEqual({ error: 'Too many messages' });
    const reply = await post(app, { text: 'reply two', inReplyTo: PARENT });
    expect(reply.status).toBe(429);
    expect(reply.headers.get('Retry-After')).toBe('1');
  });

  it('keeps posting replies after the top-level hour cap is spent', async () => {
    const { authStore, messages } = await memberSetup({ role: 'verified' });
    let clock = now();
    const postLimiter = new PostRateLimiter();
    const replyLimiter = new PostRateLimiter(REPLY_POST_CAPS);
    const app = mount(authStore, messages, { now: () => clock, postLimiter, replyLimiter });
    for (let i = 0; i < 6; i += 1) {
      clock += 1_000;
      expect((await post(app, { text: `top ${i}` })).status).toBe(200);
    }
    clock += 1_000;
    const capped = await post(app, { text: 'top 7' });
    expect(capped.status).toBe(429);
    expect(capped.headers.get('Retry-After')).toBe('10');
    for (let i = 0; i < 30; i += 1) {
      clock += 1_000;
      expect((await post(app, { text: `reply ${i}`, inReplyTo: PARENT })).status).toBe(200);
    }
    clock += 1_000;
    const replyCapped = await post(app, { text: 'reply 31', inReplyTo: PARENT });
    expect(replyCapped.status).toBe(429);
    expect(replyCapped.headers.get('Retry-After')).toBe('10');
  });

  it('logs messages.rate_limited for a limited member', async () => {
    const { authStore, messages } = await memberSetup({ role: 'moderator' });
    const replyLimiter = new PostRateLimiter(REPLY_POST_CAPS);
    vi.spyOn(replyLimiter, 'check').mockReturnValue('day');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const res = await post(mount(authStore, messages, { replyLimiter }), {
      text: 'reply',
      inReplyTo: PARENT,
    });
    const lines = [...warn.mock.calls, ...info.mock.calls, ...log.mock.calls].map((c) =>
      String(c[0]),
    );
    warn.mockRestore();
    info.mockRestore();
    log.mockRestore();
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('10');
    expect(lines.some((line) => line.includes('messages.rate_limited'))).toBe(true);
  });

  it.each([
    ['founder', { role: 'founder' as const }],
    ['initiator', { role: 'initiator' as const }],
    ['software_developer', { role: 'software_developer' as const }],
  ])('lets a %s post and reply past every cap without recording it', async (_label, patch) => {
    const { authStore, messages } = await memberSetup(patch);
    const postLimiter = new PostRateLimiter();
    const replyLimiter = new PostRateLimiter(REPLY_POST_CAPS);
    const postCheck = vi.spyOn(postLimiter, 'check');
    const replyCheck = vi.spyOn(replyLimiter, 'check');
    const app = mount(authStore, messages, { postLimiter, replyLimiter });
    for (let i = 0; i < 25; i += 1) {
      expect((await post(app, { text: `top ${i}` })).status).toBe(200);
    }
    for (let i = 0; i < 105; i += 1) {
      expect((await post(app, { text: `reply ${i}`, inReplyTo: PARENT })).status).toBe(200);
    }
    expect(postCheck).not.toHaveBeenCalled();
    expect(replyCheck).not.toHaveBeenCalled();
    postCheck.mockRestore();
    replyCheck.mockRestore();
    // Nothing was recorded: the account's first limited attempt is still allowed.
    expect(postLimiter.check('acc', now())).toBeNull();
    expect(replyLimiter.check('acc', now())).toBeNull();
  });

  it.each(['basis', 'verified', 'moderator', 'fond'] as const)(
    'still limits a %s member',
    async (role) => {
      const { authStore, messages } = await memberSetup({ role });
      const app = mount(authStore, messages);
      // A reply on the own note is free for every role, so basis reaches the limiter too.
      expect((await post(app, { text: 'reply one', inReplyTo: PARENT })).status).toBe(200);
      const limited = await post(app, { text: 'reply two', inReplyTo: PARENT });
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: 'Too many messages' });
    },
  );
});
