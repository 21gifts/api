import { Hono } from 'hono';
import { z } from 'zod';
import { earnsModeratorGroupPay, isModeratorGroupMember, roleAtLeast } from '@/lib/auth/roles';
import { resolveSession } from '@/lib/auth/service';
import type { Account, AuthStore } from '@/lib/auth/store';
import { inspectBolt11, isNip57Invoice } from '@/lib/bolt11';
import { GIFT_INVOICE_MAX_MSAT, type LnurlServerConfig } from '@/lib/config';
import {
  CONVERSATION_LIST_LIMIT,
  conversationFromMe,
  moderatorGroupDisplayName,
  serializeConversation,
  serializeConversationMessage,
  unsignedConversationDefaults,
  type ConversationThread,
  type PublicConversation,
} from '@/lib/conversation';
import { notifyConversationMessage } from '@/lib/conversation-push';
import type { ConversationStore, ConversationThreadPageQuery } from '@/lib/conversation-store';
import { logEvent } from '@/lib/log';
import { resolveMentionMarks } from '@/lib/mention';
import { isSundayRestHeader } from '@/lib/sunday-rest';
import { shownFiatFromBody, type FiatAmounts } from '@/lib/money';
import type { FetchFn } from '@/lib/lnurlp';
import { requestZapInvoice } from '@/lib/lnurl-pay';
import { CANNOT_RECEIVE, lnurlServerFetch, receivingAddress } from '@/lib/receiving-address';
import { issueSparkInvoice } from '@/lib/spark-invoice';
import type { SparkInvoiceStore } from '@/lib/spark-invoice-store';
import {
  decodeForumPhoto,
  decodeMessageFeedCursor,
  encodeMessageFeedCursor,
  forumPhotoResponse,
  MESSAGE_LIST_LIMIT,
  MESSAGE_MAX_LENGTH,
  POSITIVE_SATS_BODY_ERROR,
  normalizeForumText,
  normalizePhotoTakenAt,
  truncatePubkeyDisplay,
  WAIT_SATS_POLL_MS,
  WAIT_SATS_TIMEOUT_MS,
  type ForumPhoto,
} from '@/lib/message';
import type {
  MessageInvoiceAttempt,
  MessageInvoiceResult,
  MessageStore,
} from '@/lib/message-store';
import { ensureAccountNostrKey } from '@/lib/nostr/keys';
import { InvoiceRateLimiter } from '@/lib/nostr/rate-limit';
import { resolveZapRelays } from '@/lib/nostr/relays';
import { signEventForAccount } from '@/lib/nostr/sign';
import { buildZapRequest, serializeZapRequest } from '@/lib/nostr/zap-request';
import type { NotificationStore } from '@/lib/notification-store';
import type { PushStore } from '@/lib/push-store';
import { InMemoryFundingStore, type FundingStore } from '@/lib/funding-store';
import { loadPayoutEligibility } from '@/lib/payout-eligibility';
import type { WalletTransferStore } from '@/lib/wallet-transfer-store';
import type { SpendPing } from '@/lib/spend-ping';
import type { TranslateTarget } from '@/lib/translate-config';
import {
  TranslateNotConfiguredError,
  TranslateUpstreamError,
  translateForumNote,
} from '@/lib/translate-note';
import { InMemoryTranslationStore, type TranslationStore } from '@/lib/translation-store';
import { bearerToken } from '@/routes/me';

/**
 * `/conversations` — signed-in private messaging (member↔member, member↔platform,
 * member↔Damus, closed moderator_group). Nothing public. An operator key
 * token cannot read member PNs.
 */

/** Collaborators the `/conversations` routes need. */
export interface ConversationRouteDeps {
  /** Server-verified wallet transfers for the shop-payment payout gate. */
  walletTransfers?: Pick<WalletTransferStore, 'hasShopPayment'>;
  /** Conversation persistence. */
  store: ConversationStore;
  /** Shared auth persistence port. */
  authStore: AuthStore;
  /** Forum store (author lookup for `POST /` from a note). */
  messageStore: MessageStore;
  /** Clock returning epoch milliseconds (injected for testability). */
  now: () => number;
  /** Optional spend ping after a new moderator-group message. */
  spendPing?: SpendPing;
  /**
   * Funding grants for moderator-group spend-ping eligibility (default:
   * empty {@link InMemoryFundingStore}).
   */
  fundingStore?: FundingStore;
  /** First UTC day the 21.gifts recovery share is required for a payout (`RECOVERY_SHARE_REQUIRED_FROM`). Omitted or `null` → not required yet. */
  recoveryShareRequiredFrom?: string | null;
  /** LNURL fetch (invoice path). */
  fetchImpl?: FetchFn;
  /** LNURL server; omitted when off. A counterpart with a verified wallet receives on it. */
  lnurlServer?: LnurlServerConfig;
  /** Issued Spark invoices; omitted when free in-app payments are off. */
  sparkInvoices?: SparkInvoiceStore;
  /** Optional AES KEK; without it invoice signing is 503. */
  nostrKek?: Uint8Array;
  /** Invoice limiter (tests inject). */
  invoiceLimiter?: InvoiceRateLimiter;
  /** Sleep between `sinceMessageId` polls (tests inject). */
  waitSleep?: (ms: number) => Promise<void>;
  /** Max wait for `sinceMessageId` (tests inject). */
  waitTimeoutMs?: number;
  /** Poll interval for `sinceMessageId` (tests inject). */
  waitPollMs?: number;
  /** Optional push outbox; omitted skips conversation Web Push. */
  pushStore?: PushStore;
  /** Optional in-app unread source for push badge counts. */
  notificationStore?: NotificationStore;
  /**
   * Cached DeepL output (default: empty {@link InMemoryTranslationStore}).
   * SQL boot injects a second {@link PostgresTranslationStore} aimed at
   * `conversation_message_translation`. Never the forum store instance.
   */
  translationStore?: TranslationStore;
  /**
   * Optional env slice for DeepL (`TRANSLATE_URL` / `TRANSLATE_API_KEY`).
   * Default `{}`.
   */
  env?: Record<string, string | undefined>;
}

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_PHOTO_FILE_RE = /^([1-9])\.(jpg|jpeg|png|webp)$/;

const conversationMessageBody = z
  .object({
    text: z.string().optional(),
    photo: z
      .object({
        contentType: z.string(),
        data: z.string(),
        takenAt: z.unknown().nullish(),
      })
      .optional(),
    photos: z
      .array(
        z.object({
          contentType: z.string(),
          data: z.string(),
          takenAt: z.unknown().nullish(),
        }),
      )
      .max(10)
      .optional(),
    video: z.never().optional(),
  })
  .refine(
    (body) =>
      body.text !== undefined ||
      body.photo !== undefined ||
      (Array.isArray(body.photos) && body.photos.length > 0),
  );
const forumMessageBody = z.object({ forumMessageId: z.string() });
const translateBody = z.object({
  target: z.enum(['en', 'de', 'es', 'fil']),
});
const invoiceBody = z.object({
  sats: z.number().int().positive(),
  text: z.string().optional(),
  amountUsd: z.string().nullable().optional(),
  amountChf: z.string().nullable().optional(),
  amountEur: z.string().nullable().optional(),
  amountPhp: z.string().nullable().optional(),
});
const defaultInvoiceLimiter = new InvoiceRateLimiter();
const UNKNOWN_ACCOUNT_ID = '00000000-0000-0000-0000-000000000000';
const AUTHOR_WALLET_CANNOT_RECEIVE = "The author's wallet cannot receive this Bitcoin payment";

/** Default sleep between `sinceMessageId` polls. */
/* v8 ignore next 6 -- tests inject waitSleep */
async function defaultWaitSatsSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Persist a non-ok invoice attempt without changing the HTTP response on failure. Ok persist must fail the request. */
async function persistInvoiceAttempt(
  store: MessageStore,
  row: MessageInvoiceAttempt,
): Promise<void> {
  try {
    await store.recordInvoiceAttempt(row);
  } catch {
    logEvent('conversations.invoice.record_failed');
  }
}

/** Build a private-conversation invoice-attempt row. */
function invoiceAttemptBase(args: {
  now: number;
  messageId: string;
  payerAccountId: string;
  authorAccountId: string;
  amountSats: number;
  lightningAddress: string | null;
  zapRequest: Record<string, unknown> | null;
  result: MessageInvoiceResult;
  httpStatus: number;
  pr: string | null;
  paymentHash: string | null;
  description: string | null;
  descriptionHash: string | null;
  isNip57Invoice: boolean;
  conversationId: string | null;
  conversationMessageId: string | null;
  lnurlResponse?: Record<string, unknown> | null;
  shown?: { pinned: false } | { pinned: true; fiat: FiatAmounts };
}): MessageInvoiceAttempt {
  const shown = args.shown?.pinned === true ? args.shown : undefined;
  return {
    id: crypto.randomUUID(),
    createdAt: new Date(args.now),
    messageId: args.messageId,
    payerAccountId: args.payerAccountId,
    authorAccountId: args.authorAccountId,
    amountSats: args.amountSats,
    lightningAddress: args.lightningAddress,
    zapRequest: args.zapRequest,
    result: args.result,
    httpStatus: args.httpStatus,
    pr: args.pr,
    paymentHash: args.paymentHash,
    description: args.description,
    descriptionHash: args.descriptionHash,
    isNip57Invoice: args.isNip57Invoice,
    lnurlResponse: args.lnurlResponse ?? null,
    conversationId: args.conversationId,
    conversationMessageId: args.conversationMessageId,
    fiatPinned: shown !== undefined,
    amountUsd: shown?.fiat.usd ?? null,
    amountChf: shown?.fiat.chf ?? null,
    amountEur: shown?.fiat.eur ?? null,
    amountPhp: shown?.fiat.php ?? null,
  };
}

/** Resolve the account behind a request's bearer session, or `null`. */
async function authedAccount(
  deps: ConversationRouteDeps,
  header: string | undefined,
): Promise<Account | null> {
  const token = bearerToken(header);
  if (token === null) {
    return null;
  }
  return resolveSession(deps.authStore, deps.now(), token);
}

function utcDayFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Whether this account has a live living-room top-level post (not the
 * profile note) whose `createdAt` falls on the UTC day of `nowMs`.
 *
 * @param messageStore - Forum store.
 * @param account - Caller.
 * @param nowMs - Clock.
 * @returns True when the newest non-profile top-level post is today UTC.
 */
async function hasLivingRoomPostOnUtcDay(
  messageStore: MessageStore,
  account: Account,
  nowMs: number,
): Promise<boolean> {
  const posts = await messageStore.listPostsByAccount(account.id, MESSAGE_LIST_LIMIT);
  const profileId = account.profileMessageId ?? null;
  const newest = posts.find((row) => row.id !== profileId);
  if (newest === undefined) {
    return false;
  }
  return utcDayFromMs(newest.createdAt.getTime()) === utcDayFromMs(nowMs);
}

async function platformAccount(store: AuthStore): Promise<Account | undefined> {
  const accounts = await store.listAccounts();
  return accounts.find((account) => account.isPlatform === true);
}

function canAccess(
  thread: ConversationThread,
  account: Account,
  platformId: string | null,
): boolean {
  if (thread.kind === 'moderator_group') {
    return isModeratorGroupMember(account);
  }
  if (thread.accountA === account.id || thread.accountB === account.id) {
    return true;
  }
  if (!roleAtLeast(account.role, 'moderator')) {
    return false;
  }
  if (thread.kind === 'member_platform') {
    return true;
  }
  return platformId !== null && (thread.accountA === platformId || thread.accountB === platformId);
}

/** Resolve the account receiving a member/member or member/platform gift. */
async function giftCounterpart(
  thread: ConversationThread,
  viewer: Account,
  platform: Account | undefined,
  authStore: AuthStore,
): Promise<Account | undefined> {
  let counterpartId: string | null;
  if (thread.accountA === viewer.id) {
    counterpartId = thread.accountB;
  } else if (thread.accountB === viewer.id) {
    counterpartId = thread.accountA;
  } else if (
    roleAtLeast(viewer.role, 'moderator') &&
    platform !== undefined &&
    (thread.accountA === platform.id || thread.accountB === platform.id)
  ) {
    counterpartId = thread.accountA === platform.id ? thread.accountB : thread.accountA;
  } else if (thread.kind === 'member_platform' && roleAtLeast(viewer.role, 'moderator')) {
    counterpartId = thread.accountA;
    /* v8 ignore start -- canAccess already rejected non-parties */
  } else {
    counterpartId = null;
  }
  if (counterpartId === null) {
    return undefined;
  }
  /* v8 ignore stop */
  return authStore.getAccount(counterpartId);
}

/**
 * Counterpart 21.gifts account id for list/open JSON. Damus-only threads
 * omit it so a truncated npub is never paired with an account id.
 *
 * Same party selection as {@link counterpartName} `otherId`, except Damus
 * is always `null`. Staff who are not a party of a thread that includes
 * the platform see the other account (the member), not the platform.
 *
 * @param thread - Stored thread.
 * @param viewerId - Session account id.
 * @param platformId - Official platform account id, or `null`.
 */
function counterpartAccountId(
  thread: ConversationThread,
  viewerId: string,
  platformId: string | null,
): string | null {
  if (thread.kind === 'member_damus') {
    return null;
  }
  if (thread.accountA === viewerId) {
    return thread.accountB;
  }
  if (thread.accountB === viewerId) {
    return thread.accountA;
  }
  if (platformId !== null) {
    if (thread.accountA === platformId) {
      return thread.accountB;
    }
    if (thread.accountB === platformId) {
      return thread.accountA;
    }
  }
  return thread.accountA;
}

/**
 * Counterpart display name for member JSON. Damus-only names may be a
 * truncated npub; 21gifts members never expose npubs.
 *
 * @param thread - Stored thread.
 * @param otherId - Counterpart id from {@link counterpartAccountId}.
 * @param other - Counterpart account, or `undefined` (group, no 21.gifts account, or missing).
 */
function counterpartName(
  thread: ConversationThread,
  otherId: string | null,
  other: Account | undefined,
): string {
  const groupName = moderatorGroupDisplayName(thread.kind);
  if (groupName !== null) {
    return groupName;
  }
  if (thread.kind === 'member_damus' && thread.counterpartPubkey !== null) {
    return truncatePubkeyDisplay(thread.counterpartPubkey);
  }
  if (otherId === null) {
    return thread.kind === 'member_platform' ? '21.gifts' : 'member';
  }
  const name = other?.name?.trim() ?? '';
  if (name !== '') {
    return name;
  }
  if (other?.isPlatform === true) {
    return '21.gifts';
  }
  return 'member';
}

/**
 * List/open JSON of one thread for the viewer. The counterpart is looked up
 * once for its name and for `canReceive` ({@link receivingAddress} non-null);
 * the moderator group has no single counterpart and never receives.
 */
async function publicThread(
  thread: ConversationThread,
  account: Account,
  authStore: AuthStore,
  platformId: string | null,
  unread: boolean,
  unreadMessageCount: number,
  lnurlServer: LnurlServerConfig | undefined,
): Promise<PublicConversation> {
  const otherId = counterpartAccountId(thread, account.id, platformId);
  const other =
    otherId === null || moderatorGroupDisplayName(thread.kind) !== null
      ? undefined
      : await authStore.getAccount(otherId);
  return serializeConversation(
    { ...thread, name: counterpartName(thread, otherId, other) },
    conversationFromMe({
      senderAccountId: thread.lastSenderAccountId,
      actorAccountId: thread.lastActorAccountId,
      viewerId: account.id,
    }),
    unread,
    unreadMessageCount,
    otherId,
    other !== undefined && receivingAddress(other, lnurlServer) !== null,
  );
}

/**
 * Authenticated photo bytes for a conversation message still.
 *
 * Same handler for `/photo` (index 0) and `/photo/:file` (indices 1–9).
 * Bearer + canAccess; bytes are never public. Index 0 is `/photo` only
 * (no Damus `.jpg` aliases).
 *
 * @param deps - Conversation collaborators.
 * @param conversationId - Path conversation id.
 * @param messageId - Path message id.
 * @param header - Authorization header (Bearer session).
 * @param index - Extra still index (1–9). Omitted = photo 0 (`getPhoto`).
 * @returns 200 bytes, 401, 404, or 503.
 */
async function serveConversationPhoto(
  deps: ConversationRouteDeps,
  conversationId: string,
  messageId: string,
  header: string | undefined,
  index?: number,
): Promise<Response> {
  const account = await authedAccount(deps, header);
  if (account === null) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  if (!CONVERSATION_ID_RE.test(messageId)) {
    return Response.json({ error: 'Photo not found' }, { status: 404 });
  }
  try {
    const thread = await deps.store.getById(conversationId);
    const platform = await platformAccount(deps.authStore);
    if (thread === undefined || !canAccess(thread, account, platform?.id ?? null)) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    const row = await deps.store.getMessageById(messageId);
    if (row === undefined || row.conversationId !== conversationId) {
      return Response.json({ error: 'Photo not found' }, { status: 404 });
    }
    const photo =
      index === undefined
        ? await deps.store.getPhoto(messageId)
        : await deps.store.getExtraPhoto(messageId, index);
    if (photo === null) {
      return Response.json({ error: 'Photo not found' }, { status: 404 });
    }
    const res = forumPhotoResponse(photo);
    res.headers.set('Cache-Control', 'private, no-store');
    res.headers.delete('Access-Control-Allow-Origin');
    return res;
  } catch {
    logEvent('conversations.photo.failed');
    return Response.json({ error: 'Conversations are unavailable' }, { status: 503 });
  }
}

/**
 * Build the `/conversations` route group. `GET /` lists the inbox and never
 * pins `moderator_group`; `GET /moderator-group` is the closed-group tool
 * for every group member (`isModeratorGroupMember`: at least director, not
 * the platform account). Photo GET routes and
 * `POST /:id/messages/:messageId/translate` register before `GET /:id`.
 *
 * @param deps - Stores, clock, optional spend ping, invoice collaborators, wait injects, optional push and notification stores, optional `translationStore` (default empty `InMemoryTranslationStore`), optional `env`, and the optional `lnurlServer` and `sparkInvoices` for wallet-backed counterparts.
 * @returns A Hono app with list/open/read/reply/invoice/photo/translate routes and GET `/moderator-group`.
 */
export function conversationRoutes(deps: ConversationRouteDeps): Hono {
  const invoiceLimiter = deps.invoiceLimiter ?? defaultInvoiceLimiter;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const translationStore = deps.translationStore ?? new InMemoryTranslationStore();

  return new Hono()
    .get('/', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      try {
        const platform = await platformAccount(deps.authStore);
        const threads = await deps.store.listVisible(
          account.id,
          roleAtLeast(account.role, 'moderator'),
          platform?.id ?? null,
          CONVERSATION_LIST_LIMIT,
          false,
        );
        const conversations: PublicConversation[] = [];
        const staff = roleAtLeast(account.role, 'moderator');
        const platformId = platform?.id ?? null;
        for (const thread of threads) {
          if (thread.kind === 'moderator_group') {
            continue;
          }
          const inbound = await deps.store.hasInboundMessage(
            thread.id,
            account.id,
            staff,
            platformId,
          );
          const ownContactTicket =
            thread.kind === 'member_platform' &&
            thread.accountA === account.id &&
            (thread.lastText !== '' || thread.lastSats > 0);
          const sentByViewer = conversationFromMe({
            senderAccountId: thread.lastSenderAccountId,
            actorAccountId: thread.lastActorAccountId,
            viewerId: account.id,
          });
          if (!inbound && !ownContactTicket && !sentByViewer) {
            continue;
          }
          const unreadMessageCount = await deps.store.countUnread(
            thread.id,
            account.id,
            staff,
            platformId,
          );
          const unread = unreadMessageCount > 0;
          conversations.push(
            await publicThread(
              thread,
              account,
              deps.authStore,
              platformId,
              unread,
              unreadMessageCount,
              deps.lnurlServer,
            ),
          );
        }
        return c.json(
          {
            conversations,
            unreadCount: conversations.filter((row) => row.unread).length,
          },
          200,
        );
      } catch {
        logEvent('conversations.list.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    })
    .post('/', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const parsed = forumMessageBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'Expected a JSON body with a "forumMessageId" string' }, 400);
      }
      if (!CONVERSATION_ID_RE.test(parsed.data.forumMessageId)) {
        return c.json({ error: 'Not found' }, 404);
      }
      try {
        const note = await deps.messageStore.getById(parsed.data.forumMessageId);
        if (note === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const ourPubkey = await deps.authStore.getNostrPublicKey(account.id);
        if (
          note.accountId === account.id ||
          (ourPubkey !== undefined &&
            note.authorPubkey !== null &&
            note.authorPubkey.toLowerCase() === ourPubkey.toLowerCase())
        ) {
          return c.json({ error: 'Cannot message yourself' }, 400);
        }
        const now = new Date(deps.now());
        let thread: ConversationThread;
        if (note.accountId !== null) {
          const author = await deps.authStore.getAccount(note.accountId);
          if (author?.isPlatform === true) {
            thread = await deps.store.openMemberPlatform(account.id, author.id, now);
          } else {
            thread = await deps.store.openMemberMember(account.id, note.accountId, now);
          }
        } else if (note.authorPubkey !== null && note.authorPubkey !== '') {
          thread = await deps.store.openMemberDamus(account.id, note.authorPubkey, now);
        } else {
          return c.json({ error: 'Not found' }, 404);
        }
        const platform = await platformAccount(deps.authStore);
        const platformId = platform?.id ?? null;
        const unreadMessageCount = await deps.store.countUnread(
          thread.id,
          account.id,
          roleAtLeast(account.role, 'moderator'),
          platformId,
        );
        return c.json(
          await publicThread(
            thread,
            account,
            deps.authStore,
            platformId,
            unreadMessageCount > 0,
            unreadMessageCount,
            deps.lnurlServer,
          ),
          200,
        );
      } catch {
        logEvent('conversations.open.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    })
    .get('/moderator-group', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      if (!isModeratorGroupMember(account)) {
        return c.json({ error: 'Not found' }, 404);
      }
      try {
        const platform = await platformAccount(deps.authStore);
        if (platform === undefined) {
          logEvent('conversations.moderator_group.failed');
          return c.json({ error: 'Conversations are unavailable' }, 503);
        }
        const thread = await deps.store.ensureModeratorGroup(platform.id, new Date(deps.now()));
        const unreadMessageCount = await deps.store.countUnread(
          thread.id,
          account.id,
          roleAtLeast(account.role, 'moderator'),
          platform.id,
        );
        return c.json(
          {
            conversation: await publicThread(
              thread,
              account,
              deps.authStore,
              platform.id,
              unreadMessageCount > 0,
              unreadMessageCount,
              deps.lnurlServer,
            ),
          },
          200,
        );
      } catch {
        logEvent('conversations.moderator_group.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    })
    .get('/:id/messages/:messageId/photo/:file', async (c) => {
      if ((await authedAccount(deps, c.req.header('authorization'))) === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const match = CONVERSATION_PHOTO_FILE_RE.exec(c.req.param('file'));
      if (match === null) {
        return c.json({ error: 'Photo not found' }, 404);
      }
      return serveConversationPhoto(
        deps,
        c.req.param('id'),
        c.req.param('messageId'),
        c.req.header('authorization'),
        Number(match[1]),
      );
    })
    .get('/:id/messages/:messageId/photo', async (c) =>
      serveConversationPhoto(
        deps,
        c.req.param('id'),
        c.req.param('messageId'),
        c.req.header('authorization'),
      ),
    )
    .post('/:id/messages/:messageId/translate', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const id = c.req.param('id');
      if (!CONVERSATION_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const messageId = c.req.param('messageId');
      if (!CONVERSATION_ID_RE.test(messageId)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const parsed = translateBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      const target: TranslateTarget = parsed.data.target;
      try {
        const thread = await deps.store.getById(id);
        const platform = await platformAccount(deps.authStore);
        if (thread === undefined || !canAccess(thread, account, platform?.id ?? null)) {
          return c.json({ error: 'Not found' }, 404);
        }
        const row = await deps.store.getMessageById(messageId);
        if (row === undefined || row.conversationId !== id) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (row.text.trim() === '') {
          return c.json({ error: 'Invalid body' }, 400);
        }
        const result = await translateForumNote(
          translationStore,
          deps.env ?? {},
          messageId,
          row.text,
          target,
          fetchImpl,
        );
        return c.json({ translatedText: result.translatedText, cached: result.cached }, 200);
      } catch (err) {
        if (err instanceof TranslateNotConfiguredError) {
          return c.json({ error: 'Translate is not configured' }, 503);
        }
        if (err instanceof TranslateUpstreamError) {
          return c.json({ error: 'Translate upstream failed' }, 502);
        }
        logEvent('conversations.translate.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    })
    .get('/:id', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const id = c.req.param('id');
      if (!CONVERSATION_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const sinceMessageId = c.req.query('sinceMessageId');
      if (sinceMessageId !== undefined && !CONVERSATION_ID_RE.test(sinceMessageId)) {
        return c.json({ error: 'Expected sinceMessageId to be a UUID' }, 400);
      }
      const limitQuery = c.req.query('limit');
      let limit: number;
      if (limitQuery === undefined) {
        limit = CONVERSATION_LIST_LIMIT;
      } else if (/^\d+$/.test(limitQuery)) {
        const n = Number(limitQuery);
        if (n < 1 || n > CONVERSATION_LIST_LIMIT) {
          return c.json({ error: 'Invalid limit' }, 400);
        }
        limit = n;
      } else {
        return c.json({ error: 'Invalid limit' }, 400);
      }
      const cursorQuery = c.req.query('cursor');
      let cursor: ConversationThreadPageQuery['cursor'] = null;
      if (cursorQuery !== undefined) {
        const decoded = decodeMessageFeedCursor(cursorQuery);
        if (decoded === null || decoded.k !== 't' || !CONVERSATION_ID_RE.test(decoded.i)) {
          return c.json({ error: 'Invalid cursor' }, 400);
        }
        cursor = { c: new Date(decoded.c), i: decoded.i };
      }
      try {
        const thread = await deps.store.getById(id);
        const platform = await platformAccount(deps.authStore);
        if (thread === undefined || !canAccess(thread, account, platform?.id ?? null)) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (
          thread.kind === 'moderator_group' &&
          isSundayRestHeader(deps.now(), c.req.header('Time-Zone'))
        ) {
          return c.json({ error: 'SUNDAY_REST' }, 403);
        }
        const started = deps.now();
        const timeoutMs = deps.waitTimeoutMs ?? WAIT_SATS_TIMEOUT_MS;
        const pollMs = deps.waitPollMs ?? WAIT_SATS_POLL_MS;
        const sleep = deps.waitSleep ?? defaultWaitSatsSleep;
        while (sinceMessageId !== undefined && deps.now() - started < timeoutMs) {
          const found = await deps.store.getMessageById(sinceMessageId);
          if (found?.conversationId === id) {
            break;
          }
          await sleep(pollMs);
        }
        const rows = await deps.store.listThreadPage({
          conversationId: id,
          limit,
          cursor: sinceMessageId === undefined ? cursor : null,
        });
        const messages = rows.map((row) =>
          serializeConversationMessage(
            row,
            conversationFromMe({
              senderAccountId: row.senderAccountId,
              actorAccountId: row.actorAccountId ?? null,
              viewerId: account.id,
            }),
            { staff: roleAtLeast(account.role, 'moderator') },
          ),
        );
        const oldest = rows[0];
        const nextCursor =
          rows.length === limit && oldest !== undefined
            ? encodeMessageFeedCursor({
                k: 't',
                c: oldest.createdAt.toISOString(),
                i: oldest.id,
              })
            : undefined;
        return c.json(
          nextCursor === undefined
            ? { messages }
            : {
                messages,
                nextCursor,
              },
          200,
        );
      } catch {
        logEvent('conversations.get.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    })
    .post('/:id/read', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const id = c.req.param('id');
      if (!CONVERSATION_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      try {
        const thread = await deps.store.getById(id);
        const platform = await platformAccount(deps.authStore);
        if (thread === undefined || !canAccess(thread, account, platform?.id ?? null)) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (
          thread.kind === 'moderator_group' &&
          isSundayRestHeader(deps.now(), c.req.header('Time-Zone'))
        ) {
          return c.json({ error: 'SUNDAY_REST' }, 403);
        }
        await deps.store.markRead(id, account.id, new Date(deps.now()));
        return c.json({ ok: true }, 200);
      } catch {
        logEvent('conversations.read.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    })
    .post('/:id', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const id = c.req.param('id');
      if (!CONVERSATION_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const raw: unknown = await c.req.json().catch(() => null);
      if (
        raw !== null &&
        typeof raw === 'object' &&
        Array.isArray((raw as { photos?: unknown }).photos) &&
        (raw as { photos: unknown[] }).photos.length > 10
      ) {
        return c.json({ error: 'At most 10 photos' }, 400);
      }
      const parsed = conversationMessageBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: 'Expected a JSON body with text and/or photo' }, 400);
      }
      const text = normalizeForumText(parsed.data.text ?? '');
      if (text === null) {
        return c.json({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` }, 400);
      }
      let photo: ForumPhoto | undefined;
      let extraPhotos: ForumPhoto[] = [];
      const gallery = parsed.data.photos;
      if (gallery !== undefined && gallery.length > 0) {
        const decodedGallery: ForumPhoto[] = [];
        for (const item of gallery) {
          const decoded = decodeForumPhoto(item.contentType, item.data);
          if (decoded === null) {
            return c.json({ error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
          }
          decoded.takenAt = normalizePhotoTakenAt(item.takenAt);
          decodedGallery.push(decoded);
        }
        const [first, ...rest] = decodedGallery;
        /* v8 ignore next 3 -- gallery.length > 0 after successful decode */
        if (first === undefined) {
          return c.json({ error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
        }
        photo = first;
        extraPhotos = rest;
      } else if (parsed.data.photo !== undefined) {
        const decoded = decodeForumPhoto(parsed.data.photo.contentType, parsed.data.photo.data);
        if (decoded === null) {
          return c.json({ error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
        }
        decoded.takenAt = normalizePhotoTakenAt(parsed.data.photo.takenAt);
        photo = decoded;
      }
      try {
        const thread = await deps.store.getById(id);
        const platform = await platformAccount(deps.authStore);
        if (thread === undefined || !canAccess(thread, account, platform?.id ?? null)) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (
          thread.kind === 'moderator_group' &&
          isSundayRestHeader(deps.now(), c.req.header('Time-Zone'))
        ) {
          return c.json({ error: 'SUNDAY_REST' }, 403);
        }
        if (text === '' && photo === undefined) {
          return c.json(
            { error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters or include a photo` },
            400,
          );
        }
        const staffOnPlatform =
          thread.kind !== 'moderator_group' &&
          roleAtLeast(account.role, 'moderator') &&
          platform !== undefined &&
          account.id !== platform.id &&
          (thread.kind === 'member_platform' ||
            thread.accountA === platform.id ||
            thread.accountB === platform.id);
        const sender: Account = staffOnPlatform && platform !== undefined ? platform : account;
        const senderName = sender.name?.trim() ?? '';
        if (!staffOnPlatform && senderName === '') {
          return c.json({ error: 'Set a name before posting' }, 400);
        }
        const actorName = account.name?.trim() ?? '';
        const mentions = await resolveMentionMarks(text, (username) =>
          deps.authStore.getAccountByUsername(username),
        );
        const created = await deps.store.appendMessage(
          {
            id: crypto.randomUUID(),
            conversationId: thread.id,
            text,
            ...(mentions.length > 0 ? { mentions } : {}),
            createdAt: new Date(deps.now()),
            senderAccountId: sender.id,
            senderPubkey: (await deps.authStore.getNostrPublicKey(sender.id)) ?? null,
            name: senderName !== '' ? senderName : '21.gifts',
            ...(thread.kind === 'moderator_group' || photo !== undefined
              ? {
                  sats: 0,
                  eventId: null,
                  nostrPublishState: 'skipped' as const,
                  nostrEvent: null,
                  claimedUntil: null,
                  actorAccountId: account.id,
                  actorName,
                }
              : {
                  ...unsignedConversationDefaults(),
                  actorAccountId: account.id,
                  actorName,
                }),
          },
          photo,
          extraPhotos.length > 0 ? extraPhotos : undefined,
        );
        if (thread.kind === 'moderator_group') {
          try {
            const address = receivingAddress(account, deps.lnurlServer)?.address ?? null;
            if (address !== null && deps.spendPing !== undefined) {
              if (!earnsModeratorGroupPay(account)) {
                logEvent('spend.ping.skipped', { reason: 'not_eligible' });
              } else {
                const publicToday = await hasLivingRoomPostOnUtcDay(
                  deps.messageStore,
                  account,
                  deps.now(),
                );
                if (publicToday) {
                  const { eligible, reason } = await loadPayoutEligibility(
                    deps.fundingStore ?? new InMemoryFundingStore(),
                    deps.authStore,
                    account,
                    deps.now(),
                    deps.recoveryShareRequiredFrom ?? null,
                    deps.walletTransfers,
                  );
                  if (!eligible) {
                    logEvent('spend.ping.skipped', { reason: reason ?? 'not_eligible' });
                  } else {
                    try {
                      await deps.spendPing.ping(address, created.id, 'moderator');
                    } catch {
                      /* persist must not fail */
                    }
                  }
                } else {
                  logEvent('spend.ping.skipped', { reason: 'no_public_post' });
                }
              }
            }
          } catch {
            /* persist must not fail */
            logEvent('spend.ping.skipped', { reason: 'posted_unreachable' });
          }
        }
        void notifyConversationMessage({
          conversations: deps.store,
          authStore: deps.authStore,
          thread,
          message: created,
          nowMs: deps.now(),
          /* v8 ignore next 6 -- createApp always injects pushStore and notificationStore */
          ...(deps.pushStore === undefined ? {} : { pushStore: deps.pushStore }),
          ...(deps.notificationStore === undefined
            ? {}
            : { notifications: deps.notificationStore }),
        }).catch(() => {
          /* v8 ignore next -- fire-and-forget enqueue */
          logEvent('conversations.push.failed');
        });
        return c.json(
          serializeConversationMessage(
            created,
            conversationFromMe({
              senderAccountId: created.senderAccountId,
              actorAccountId: account.id,
              viewerId: account.id,
            }),
            { staff: roleAtLeast(account.role, 'moderator') },
          ),
          200,
        );
      } catch {
        logEvent('conversations.reply.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    })
    .post('/:id/invoice', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const id = c.req.param('id');
      if (!CONVERSATION_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const parsed = invoiceBody.safeParse(await c.req.json().catch(() => null));
      const shown = parsed.success ? shownFiatFromBody(parsed.data) : { pinned: false as const };
      if (!parsed.success || shown === null) {
        await persistInvoiceAttempt(
          deps.messageStore,
          invoiceAttemptBase({
            now: deps.now(),
            messageId: UNKNOWN_ACCOUNT_ID,
            payerAccountId: account.id,
            authorAccountId: UNKNOWN_ACCOUNT_ID,
            amountSats: 0,
            lightningAddress: null,
            zapRequest: null,
            result: 'bad_body',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationId: null,
            conversationMessageId: null,
          }),
        );
        return c.json({ error: POSITIVE_SATS_BODY_ERROR }, 400);
      }
      const amountMsat = parsed.data.sats * 1000;
      const invoiceText = normalizeForumText(parsed.data.text ?? '');
      if (invoiceText === null) {
        await persistInvoiceAttempt(
          deps.messageStore,
          invoiceAttemptBase({
            now: deps.now(),
            messageId: UNKNOWN_ACCOUNT_ID,
            payerAccountId: account.id,
            authorAccountId: UNKNOWN_ACCOUNT_ID,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: null,
            zapRequest: null,
            result: 'bad_body',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationId: id,
            conversationMessageId: null,
          }),
        );
        return c.json({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` }, 400);
      }
      if (amountMsat > GIFT_INVOICE_MAX_MSAT) {
        await persistInvoiceAttempt(
          deps.messageStore,
          invoiceAttemptBase({
            now: deps.now(),
            messageId: UNKNOWN_ACCOUNT_ID,
            payerAccountId: account.id,
            authorAccountId: UNKNOWN_ACCOUNT_ID,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: null,
            zapRequest: null,
            result: 'bad_body',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationId: id,
            conversationMessageId: null,
          }),
        );
        return c.json({ error: POSITIVE_SATS_BODY_ERROR }, 400);
      }
      try {
        const thread = await deps.store.getById(id);
        const platform = await platformAccount(deps.authStore);
        if (thread === undefined || !canAccess(thread, account, platform?.id ?? null)) {
          return c.json({ error: 'Not found' }, 404);
        }
        const persist = (
          extra: Omit<
            Parameters<typeof invoiceAttemptBase>[0],
            'now' | 'payerAccountId' | 'conversationId'
          >,
        ): Promise<void> =>
          persistInvoiceAttempt(
            deps.messageStore,
            invoiceAttemptBase({
              now: deps.now(),
              payerAccountId: account.id,
              conversationId: thread.id,
              ...extra,
            }),
          );
        if (thread.kind === 'member_damus') {
          await persist({
            messageId: UNKNOWN_ACCOUNT_ID,
            authorAccountId: UNKNOWN_ACCOUNT_ID,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: null,
            zapRequest: null,
            result: 'no_author',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId: null,
          });
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        const counterpart = await giftCounterpart(thread, account, platform, deps.authStore);
        if (counterpart === undefined) {
          await persist({
            messageId: UNKNOWN_ACCOUNT_ID,
            authorAccountId: UNKNOWN_ACCOUNT_ID,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: null,
            zapRequest: null,
            result: 'no_author',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId: null,
          });
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        if (counterpart.id === account.id) {
          return c.json({ error: 'Cannot message yourself' }, 400);
        }
        const senderName = account.name?.trim() ?? '';
        if (senderName === '') {
          return c.json({ error: 'Set a name before posting' }, 400);
        }
        const receiving = receivingAddress(counterpart, deps.lnurlServer);
        const profileId = counterpart.profileMessageId ?? null;
        if (receiving === null || profileId === null) {
          await persist({
            messageId: profileId ?? UNKNOWN_ACCOUNT_ID,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: receiving?.address ?? null,
            zapRequest: null,
            result: 'no_author',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId: null,
          });
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        const address = receiving.address;
        const profile = await deps.messageStore.getById(profileId);
        if (profile === undefined || profile.eventId === null || profile.eventId === '') {
          await persist({
            messageId: profileId,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest: null,
            result: 'no_event',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId: null,
          });
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        const recipientPubkey = await deps.authStore.getNostrPublicKey(counterpart.id);
        if (recipientPubkey === undefined) {
          await persist({
            messageId: profile.id,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest: null,
            result: 'no_key',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId: null,
          });
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        const kek = deps.nostrKek;
        if (kek === undefined) {
          await persist({
            messageId: profile.id,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest: null,
            result: 'no_key',
            httpStatus: 503,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId: null,
          });
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        if (!invoiceLimiter.allow(account.id, deps.now())) {
          c.header('Retry-After', '10');
          await persist({
            messageId: profile.id,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest: null,
            result: 'rate_limited',
            httpStatus: 429,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId: null,
          });
          return c.json({ error: 'Too many payments' }, 429);
        }
        const conversationMessageId = crypto.randomUUID();
        const relays = resolveZapRelays(process.env);
        const unsigned = buildZapRequest({
          recipientPubkey,
          eventId: profile.eventId,
          amountMsat,
          relays,
          content: invoiceText,
        });
        let signed;
        try {
          await ensureAccountNostrKey(deps.authStore, account.id, kek);
          signed = await signEventForAccount(deps.authStore, account.id, kek, unsigned);
        } catch {
          logEvent('nostr.sign.failed', { conversationId: thread.id });
          await persist({
            messageId: profile.id,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest: null,
            result: 'sign_failed',
            httpStatus: 503,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId,
          });
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        const zapRequestJson = serializeZapRequest(signed);
        const zapRequest = signed as unknown as Record<string, unknown>;
        const zap = await requestZapInvoice({
          address,
          amountMsat,
          zapRequestJson,
          fetchImpl: lnurlServerFetch(deps.lnurlServer, fetchImpl, deps.authStore),
        });
        if (!zap.ok) {
          await persist({
            messageId: profile.id,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest,
            result: zap.reason,
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
            conversationMessageId,
            lnurlResponse: zap.lnurlResponse,
          });
          if (zap.reason === 'noZap') {
            return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
          }
          return c.json({ error: 'Could not start the Bitcoin payment' }, 400);
        }
        const inspected = inspectBolt11(zap.pr);
        const description = inspected?.description ?? null;
        const descriptionHash = inspected?.descriptionHash ?? null;
        const nip57 = isNip57Invoice(descriptionHash, zapRequestJson);
        if (!nip57) {
          await persist({
            messageId: profile.id,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest,
            result: 'not_zap',
            httpStatus: 400,
            pr: zap.pr,
            paymentHash: inspected?.paymentHash ?? null,
            description,
            descriptionHash,
            isNip57Invoice: false,
            conversationMessageId,
            lnurlResponse: zap.lnurlResponse,
          });
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        await deps.messageStore.recordInvoiceAttempt(
          invoiceAttemptBase({
            now: deps.now(),
            payerAccountId: account.id,
            conversationId: thread.id,
            messageId: profile.id,
            authorAccountId: counterpart.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: address,
            zapRequest,
            result: 'ok',
            httpStatus: 200,
            pr: zap.pr,
            paymentHash: inspected?.paymentHash ?? null,
            description,
            descriptionHash,
            isNip57Invoice: true,
            conversationMessageId,
            lnurlResponse: zap.lnurlResponse,
          }),
        );
        const sparkInvoice = await issueSparkInvoice(deps, receiving, {
          pr: zap.pr,
          paymentHash: inspected?.paymentHash ?? null,
          prAmountMsat: inspected?.amountMsat ?? null,
          amountSats: zap.amountSats,
          zapRequestJson,
        });
        return c.json(
          {
            pr: zap.pr,
            amountSats: zap.amountSats,
            messageId: conversationMessageId,
            sparkInvoice,
          },
          200,
        );
      } catch {
        logEvent('conversations.invoice.failed');
        return c.json({ error: 'Conversations are unavailable' }, 503);
      }
    });
}
