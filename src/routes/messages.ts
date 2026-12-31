import { Hono, type Context } from 'hono';
import type { OperatorLogin } from '@/lib/operator-login';
import { z } from 'zod';
import { ensureProfileMessage } from '@/lib/auth/profile-message';
import { resolveSession } from '@/lib/auth/service';
import { MISSING_REQUIREMENTS_ERROR, requireAction } from '@/lib/auth/requirements';
import { roleAtLeast } from '@/lib/auth/roles';
import type { Account, AccountRole, AuthStore } from '@/lib/auth/store';
import { inspectBolt11, isNip57Invoice } from '@/lib/bolt11';
import { GIFT_INVOICE_MAX_MSAT } from '@/lib/config';
import {
  FIAT_CENTS,
  fiatAmountToCents,
  payerDebtUnits,
  repaymentSchedule,
} from '@/lib/credit-repayment';
import { readFreshSpotRates, type FxSpotQuote } from '@/lib/fx-spot';
import { canonicalGoalAmount, type GoalCurrency, type GoalFiatCode } from '@/lib/goal-rate';
import { effectiveStatus } from '@/lib/funding';
import { InMemoryFundingStore, type FundingStore } from '@/lib/funding-store';
import type { DailyRosterStore } from '@/lib/daily-roster-store';
import { loadPayoutEligibility } from '@/lib/payout-eligibility';
import type { WalletTransferStore } from '@/lib/wallet-transfer-store';
import { checkOperator } from '@/lib/operator';
import type { GiftStore } from '@/lib/gift-store';
import { attachHeartStats } from '@/lib/heart-stats';
import { logEvent } from '@/lib/log';
import {
  checkShownFiatAgainstSpot,
  parseUsdPerBtc,
  satsToUsdCents,
  shownFiatFromBody,
  spotFiatFromSats,
  usdCentsToString,
  type FiatAmounts,
} from '@/lib/money';
import { freezePosFiatCrosses, parseTypedFiatAmount } from '@/lib/pos-charge';
import { buildPostStats } from '@/lib/post-stats';
import type { FetchFn } from '@/lib/lnurlp';
import { requestZapInvoice } from '@/lib/lnurl-pay';
import type { LnurlServerConfig } from '@/lib/config';
import { CANNOT_RECEIVE, lnurlServerFetch, receivingAddress } from '@/lib/receiving-address';
import { issueSparkInvoice } from '@/lib/spark-invoice';
import type { SparkInvoiceStore } from '@/lib/spark-invoice-store';
import {
  MESSAGE_LIST_LIMIT,
  MESSAGE_MAX_LENGTH,
  MESSAGE_PHOTO_MAX_BYTES,
  POSITIVE_SATS_BODY_ERROR,
  decodeForumPhoto,
  decodeMessageFeedCursor,
  encodeMessageFeedCursor,
  forumContentFingerprint,
  forumPhotoResponse,
  normalizeForumText,
  messagePay,
  normalizePhotoTakenAt,
  NOT_PAYABLE,
  serializeHiddenMessage,
  serializeMessage,
  unsignedNostrDefaults,
  WAIT_SATS_POLL_MS,
  WAIT_SATS_TIMEOUT_MS,
  type ForumFeedMode,
  type ForumPhoto,
  type MessageRow,
  type MessageShopAccount,
} from '@/lib/message';
import {
  collectingFiatCreditCurrency,
  textHasHashtagToken,
  typedFiatGoalCurrency,
  type MessageEditRow,
  type MessageFeedQuery,
  type MessageInvoiceAttempt,
  type MessageInvoiceResult,
  type MessageStore,
  type ShopPinRow,
} from '@/lib/message-store';
import type { TranslateTarget } from '@/lib/translate-config';
import {
  TranslateNotConfiguredError,
  TranslateUpstreamError,
  translateForumNote,
} from '@/lib/translate-note';
import { InMemoryTranslationStore, type TranslationStore } from '@/lib/translation-store';
import {
  publicExternalAuthorCredits,
  publicExternalAuthorPosts,
  publicExternalAuthorProfile,
  publicExternalAuthorReplies,
  publicExternalAuthorShops,
} from '@/lib/nostr/external-profile';
import { ensureAccountNostrKey } from '@/lib/nostr/keys';
import type { NostrPublisher } from '@/lib/nostr/publish';
import type { NostrQuerier } from '@/lib/nostr/query';
import {
  forumRateLimitExempt,
  HeartRateLimiter,
  InvoiceRateLimiter,
  PostRateLimiter,
  REPLY_POST_CAPS,
  type RateRefusal,
} from '@/lib/nostr/rate-limit';
import { resolvePublicApiBase, resolveZapRelays } from '@/lib/nostr/relays';
import { forumPhotoUrl } from '@/lib/nostr/event';
import { shopOcpPlaceInput } from '@/lib/ocp-place';
import { retractHiddenForumNotes } from '@/lib/nostr/retract';
import type { NostrRetiredKeyStore } from '@/lib/nostr/retired-key';
import { signEventForAccount } from '@/lib/nostr/sign';
import { buildZapRequest, serializeZapRequest } from '@/lib/nostr/zap-request';
import { inboxUnreadCountFor } from '@/lib/conversation-push';
import type { ConversationStore } from '@/lib/conversation-store';
import { mentionUsernames } from '@/lib/mention';
import { normalizeUsername } from '@/lib/username';
import { notifyForumMentions, notifyForumPost, notifyForumReply } from '@/lib/notification';
import type { NotificationStore } from '@/lib/notification-store';
import type { PushStore } from '@/lib/push-store';
import type { SpendPing } from '@/lib/spend-ping';
import { syncWelcomePing } from '@/lib/welcome-media';
import {
  normalizePlace,
  parseMultipartCoord,
  placeCountryCode,
  placesMatch,
  type ForumPlace,
} from '@/lib/place';
import { SHOP_NAME_REQUIRED, shopPlaceProblem, shopTextProblem } from '@/lib/shop-place';
import { shopNpub, type ShopIdentityStore } from '@/lib/shop-identity';
import {
  repaymentClose,
  repaymentDueBills,
  repaymentInvoice,
  repaymentStatus,
} from '@/routes/repayment';
import { bearerToken } from '@/routes/me';
import {
  MESSAGE_VIDEO_MAX_BYTES,
  decodeForumVideo,
  forumVideoExt,
  forumVideoFilePresent,
  parseBytesRange,
  readForumVideoBytes,
  resolveMediaDir,
  videoFilePath,
  type ForumVideo,
} from '@/lib/video';
import { stat } from 'node:fs/promises';

/**
 * Delete a `hasVideo` row whose file is missing or empty. Notes without video
 * are unchanged.
 *
 * @param store - Message store.
 * @param row - Store row.
 * @returns The row, or `null` when it was deleted. A row the store keeps, such as a
 *   credit with sats, is read again and returned while it is live; `null` when
 *   it is gone or hidden.
 */
async function dropMissingVideoRow(
  store: MessageStore,
  row: MessageRow,
): Promise<MessageRow | null> {
  if (
    row.hasVideo !== true ||
    row.videoContentType === undefined ||
    row.videoContentType === null
  ) {
    return row;
  }
  const present = await forumVideoFilePresent(resolveMediaDir(), row.id, row.videoContentType);
  if (present) {
    return row;
  }
  if (!(await store.deleteById(row.id))) {
    const kept = await store.getById(row.id);
    return kept !== undefined && kept.deletedAt === null ? kept : null;
  }
  logEvent('messages.video.dropped');
  return null;
}

/** True when `err` is a Node errno with `code === 'ENOENT'`. */
function isPathNotFound(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/** Placeholder author id when the message/author is unknown at persist time. */
const UNKNOWN_ACCOUNT_ID = '00000000-0000-0000-0000-000000000000';

/** Whole-sat ceiling for optional `goalSats` (`GIFT_INVOICE_MAX_MSAT / 1000`). */
const GOAL_SATS_MAX = GIFT_INVOICE_MAX_MSAT / 1000;

/** 400 body when the author's LNURL cannot mint a forum-creditable zap (`noZap` / `not_zap`). */
const AUTHOR_WALLET_CANNOT_RECEIVE = "The author's wallet cannot receive this Bitcoin payment";

/** 503 code when a heart cannot get its fee-free Spark invoice; a heart never falls back to Lightning. */
const HEART_UNAVAILABLE = 'HEART_UNAVAILABLE';

/**
 * Persist an invoice attempt without failing the HTTP payment response.
 *
 * @param store - Forum store.
 * @param row - Attempt row.
 */
async function persistInvoiceAttempt(
  store: MessageStore,
  row: MessageInvoiceAttempt,
): Promise<void> {
  try {
    await store.recordInvoiceAttempt(row);
  } catch {
    logEvent('message.invoice.record_failed');
  }
}

/** Hold the payer account lock before the target message lock in one store transaction. */
function withPayerMessageLocks<T>(
  store: MessageStore,
  payerAccountId: string,
  messageId: string,
  run: (lockedStore: MessageStore) => Promise<T>,
): Promise<T> {
  return store.withAccountLocks([payerAccountId], (accountLockedStore) =>
    accountLockedStore.withMessageLock(messageId, run),
  );
}

/**
 * Build an invoice-attempt row (caller sets result-specific fields).
 *
 * @param args - Common fields for every attempt after auth.
 */
function invoiceAttemptBase(args: {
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
  lnurlResponse?: Record<string, unknown> | null;
  /**
   * Amounts to record. `pinned: true` amounts passed the spot check (or were
   * priced by the server at the spot) and are the snapshot of an `ok` row.
   * `pinned: false` with `fiat` records unchecked or refused amounts a payer
   * sent (invalid text, above the spot, no amount in the credit currency, or
   * no usable spot); such an attempt mints nothing.
   */
  shown?: ShownInvoiceFiat;
  heart?: boolean;
}): MessageInvoiceAttempt {
  const fiat = args.shown?.fiat;
  return {
    id: crypto.randomUUID(),
    createdAt: new Date(),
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
    conversationId: null,
    conversationMessageId: null,
    fiatPinned: args.shown?.pinned === true,
    // Pinned here only after the spot check, so the server checked these amounts.
    ...(args.shown?.pinned === true ? { fiatSpotChecked: true } : {}),
    amountUsd: fiat?.usd ?? null,
    amountChf: fiat?.chf ?? null,
    amountEur: fiat?.eur ?? null,
    amountPhp: fiat?.php ?? null,
    heart: args.heart === true,
  };
}

/** Shown amounts on a forum invoice attempt (see {@link invoiceAttemptBase}). */
type ShownInvoiceFiat = { pinned: false; fiat?: FiatAmounts } | { pinned: true; fiat: FiatAmounts };

/** 400 text when a shown amount is above the server spot value of the invoice sats. */
const SHOWN_ABOVE_SPOT_ERROR = 'Shown amount is above the current price';

/**
 * Refusal text when a gift on a collecting fiat credit has no amount in its
 * currency: the 400 here, and the 409 `credit_currency` of
 * `POST /debug/invoices/settle` (`routes/debug-payments.ts`).
 */
export const SHOWN_CREDIT_CURRENCY_ERROR = 'A gift to this credit needs an amount in its currency';

/** Outcome of {@link spotCheckedShown} and {@link creditGiftShown}. */
type ShownSpotCheck =
  | { ok: true; shown: ShownInvoiceFiat }
  | {
      ok: false;
      status: 400 | 503;
      error: string;
      result: 'bad_body' | 'spot_unavailable';
      shown: ShownInvoiceFiat;
    };

/**
 * Decide whether the amounts a payer was shown may be the gift's settlement
 * snapshot. That snapshot is what a fiat credit counts toward its goal and
 * what each giver is repaid, so the payer must not be able to claim more
 * than the sats are worth.
 *
 * The stored spot quote is read once. A quote whose `asOf` is
 * `FX_SPOT_MAX_AGE_MS` or older (or unreadable) counts as no quote, as in
 * the shop price check ({@link readFreshSpotRates}).
 * Shown amounts within `SHOWN_FIAT_SPOT_TOLERANCE_PERCENT` of the exact spot
 * value stay pinned. An amount above it is a 400 refusal (`bad_body`).
 * Without a usable quote, when the read throws, or without a rate for a
 * shown currency, it is a 503 refusal (`spot_unavailable`): the route mints
 * nothing, because a shown amount is never replaced later by sats priced at
 * another spot (`docs/fiat-amounts.md`).
 *
 * A refused attempt records the sent amounts with `pinned: false`.
 *
 * @param deps - Route deps (`fxSpot`, `now`).
 * @param shown - Parsed shown amounts.
 * @param sats - Invoice sats.
 * @returns The shown amounts to store, or the 400/503 refusal with the
 *   attempt result and the amounts to record on it.
 */
async function spotCheckedShown(
  deps: MessagesRouteDeps,
  shown: ShownInvoiceFiat,
  sats: number,
): Promise<ShownSpotCheck> {
  if (!shown.pinned) {
    return { ok: true, shown };
  }
  const check = checkShownFiatAgainstSpot(shown.fiat, sats, await freshSpotRates(deps));
  if (check === 'within') {
    return { ok: true, shown };
  }
  const refused: ShownInvoiceFiat = { pinned: false, fiat: shown.fiat };
  if (check === 'above') {
    return {
      ok: false,
      status: 400,
      error: SHOWN_ABOVE_SPOT_ERROR,
      result: 'bad_body',
      shown: refused,
    };
  }
  return {
    ok: false,
    status: 503,
    error: 'Messages are unavailable',
    result: 'spot_unavailable',
    shown: refused,
  };
}

/**
 * Rates of the stored spot quote, read once, when it may still price a gift.
 * A quote whose `asOf` is `FX_SPOT_MAX_AGE_MS` or older (or unreadable), no
 * quote, no reader, and a read that throws are all null.
 *
 * @param deps - Route deps (`fxSpot`, `now`).
 * @returns Fiat per 1 BTC, or null.
 */
function freshSpotRates(deps: MessagesRouteDeps): Promise<FxSpotQuote['rates'] | null> {
  return readFreshSpotRates(deps.fxSpot, deps.now());
}

/**
 * Make a gift to a fiat credit that is still collecting (`goalRepayable`, a
 * typed amount in USD, CHF, EUR, or PHP, no `goalFundedAt`) carry an amount
 * in the credit currency from the moment it is minted. Without one, its sats
 * would count nothing toward the typed goal and, after settlement, be priced
 * at a later spot or not at all.
 *
 * - Shown amounts (already spot-checked) without the credit currency are a
 *   400 refusal (`bad_body`), recorded unpinned.
 * - Without shown amounts, the server pins the gift itself: it prices `sats`
 *   at the same fresh stored spot ({@link freshSpotRates},
 *   {@link spotFiatFromSats}). When that gives no amount in the credit
 *   currency (no fresh quote, a failed read, or no rate for it), it is a 503
 *   refusal (`spot_unavailable`) and nothing is minted.
 *
 * Any other note keeps the amounts as they are, and reads no spot here.
 * Gifts that never pass this route (a zap without a 21.gifts invoice, an
 * invoice minted unpinned before this rule) are held to the same rule when
 * they settle (`collectingCreditSettlementFiat` in `nostr/zap-index.ts`),
 * priced at a stored quote whose `asOf` lies within `FX_SPOT_MAX_AGE_MS` of
 * their payment time.
 *
 * @param deps - Route deps (`fxSpot`, `now`).
 * @param row - The note being paid, read under its lock.
 * @param shown - Spot-checked shown amounts.
 * @param sats - Invoice sats.
 * @returns The amounts to store on the invoice, or the refusal.
 */
async function creditGiftShown(
  deps: MessagesRouteDeps,
  row: MessageRow,
  shown: ShownInvoiceFiat,
  sats: number,
): Promise<ShownSpotCheck> {
  const currency = collectingFiatCreditCurrency(row);
  if (currency === null) {
    return { ok: true, shown };
  }
  const field = FIAT_CENTS[currency];
  if (shown.pinned) {
    return shown.fiat[field] === null
      ? {
          ok: false,
          status: 400,
          error: SHOWN_CREDIT_CURRENCY_ERROR,
          result: 'bad_body',
          shown: { pinned: false, fiat: shown.fiat },
        }
      : { ok: true, shown };
  }
  const rates = await freshSpotRates(deps);
  const fiat = rates === null ? null : spotFiatFromSats(sats, rates);
  if (fiat === null || fiat[field] === null) {
    return {
      ok: false,
      status: 503,
      error: 'Messages are unavailable',
      result: 'spot_unavailable',
      shown,
    };
  }
  return { ok: true, shown: { pinned: true, fiat } };
}

/**
 * `/messages` — signed-in member forum: list every message, post text and/or
 * one photo when the account has a display name, serve photo bytes publicly
 * for Nostr clients, and pay a published note. Shares the {@link AuthStore}
 * with `/auth` and `/me`.
 */

/** Collaborators the `/messages` routes need. */
export interface MessagesRouteDeps {
  /** Server-verified wallet transfers for the shop-payment payout gate. */
  walletTransfers?: Pick<WalletTransferStore, 'hasShopPayment'>;
  /** Forum persistence. */
  store: MessageStore;
  /** Shared auth persistence port. */
  authStore: AuthStore;
  /** Clock returning epoch milliseconds (injected for testability). */
  now: () => number;
  /** Optional AES KEK; without it invoice signing is 503. */
  nostrKek?: Uint8Array;
  /** LNURL fetch (invoice path). */
  fetchImpl?: FetchFn;
  /** LNURL server; omitted when off. Members with a verified wallet receive on it. */
  lnurlServer?: LnurlServerConfig;
  /** Issued Spark invoices; omitted when free in-app payments are off. */
  sparkInvoices?: SparkInvoiceStore;
  /** Stored Spark invoices for the repayment routes, also when free in-app payments are off. */
  storedSparkInvoices?: Pick<SparkInvoiceStore, 'listByPaymentHashes' | 'issue'>;
  /** Spark coordinator base URL for the repayment routes; omitted when free in-app payments are off. */
  sparkOperatorUrl?: string;
  /** Top-level note limiter (tests inject). */
  postLimiter?: PostRateLimiter;
  /** Reply limiter, a budget separate from top-level notes (tests inject). */
  replyLimiter?: PostRateLimiter;
  /** Invoice limiter (tests inject). */
  invoiceLimiter?: InvoiceRateLimiter;
  /**
   * Repayment invoice limiter (test-only override; omitted → the module
   * limiter).
   */
  repaymentLimiter?: InvoiceRateLimiter;
  /** Heart limiter, separate from the invoice limiter (tests inject). */
  heartLimiter?: HeartRateLimiter;
  /** Optional push outbox; also the bell-subscriber list. */
  pushStore?: PushStore;
  /**
   * Optional spend ping. After a new top-level persist with a Lightning
   * Address, the route awaits
   * `ping(address, created.id, 'daily', effectiveStatus(grant, now))`
   * only when `eligibleToday` and the new row has media. A verified account
   * also welcome-pings the newest live top-level photo or video, including
   * an About-me note that already existed, independent of `eligibleToday`.
   * Omitted → skip. Failures are logged and do not fail the 200.
   */
  spendPing?: SpendPing;
  /**
   * Shop identities. With `shopKek` (or `nostrKek`), a write that makes a
   * note a public shop creates its key after the commit. The response
   * carries `shopNpub` only for a listed shop. The OpenCryptoPay
   * outbox is queued by the store write itself. Omitted → no shop keys.
   */
  shopIdentities?: ShopIdentityStore;
  /** KEK for new shop keys. Default `nostrKek`. */
  shopKek?: Uint8Array;
  /**
   * Funding grants for spend-ping eligibility (default: empty
   * {@link InMemoryFundingStore}).
   */
  fundingStore?: FundingStore;
  /** First UTC day the 21.gifts recovery share is required for a payout (`RECOVERY_SHARE_REQUIRED_FROM`). Omitted or `null` → not required yet. */
  recoveryShareRequiredFrom?: string | null;
  /** Daily payout roster for the daily grant's 50 % shop-spend minimum. */
  rosterStore?: Pick<DailyRosterStore, 'get'>;
  /**
   * Outbound house gifts. A `welcome` gift with description `21gifts welcome` recorded under the author's
   * username at or after the wallet verification stops a second welcome ping.
   * Omitted → skips the gift-record checks; only the reply check counts (a
   * `Welcome` reply from the platform account or the configured Fond account
   * that passes `canSignFondPayouts`).
   */
  giftStore?: Pick<GiftStore, 'listOutbound'>;
  /**
   * Optional in-app notification store. When present, living-room events
   * fan out via {@link notifyForumPost} / {@link notifyForumReply} to every
   * account except the actor and except mention account ids on the created
   * row (no-op when the actor is the official platform account); Web Push
   * still uses `pushStore` subscriptions.
   */
  notificationStore?: NotificationStore;
  /** Optional inbox store; forum/zap payloads include listed unread when set. */
  conversationStore?: ConversationStore;
  /**
   * Optional Nostr publisher for staff-hide NIP-09. Omitted (or omitted
   * `nostrKek`) → skip retract after `markDeleted`.
   */
  nostrPublisher?: NostrPublisher;
  /**
   * Retired Nostr keys KEK rotation kept (`nostr_retired_key`). The retract
   * signs the deletion of a note signed before the rotation with them.
   * Omitted (memory boots) → only the current key signs deletions.
   */
  nostrRetiredKeys?: NostrRetiredKeyStore | undefined;
  /**
   * Optional env slice for retract relays, public media URLs, and Cloudflare
   * purge. Omitted → `{}` on the DELETE retract path.
   */
  env?: Record<string, string | undefined>;
  /**
   * Kind:0 querier for `GET /:id/external-profile`. Omitted → that route
   * still returns the stored name and npub, with no relay read.
   */
  nostrQuerier?: NostrQuerier;
  /**
   * Relay URLs for that lookup. Omitted → `resolveZapRelays(env)`.
   * An empty list skips the lookup.
   */
  nostrRelayUrls?: readonly string[];
  /**
   * DNS lookup for a NIP-05 host. Tests inject this. Omitted → `node:dns`.
   * Unused when `fetchImpl` is omitted: nip05 is then left off.
   */
  lookupHost?: (hostname: string) => Promise<readonly string[]>;
  /**
   * Cached DeepL output per message and locale (default: empty
   * {@link InMemoryTranslationStore}).
   */
  translationStore?: TranslationStore;
  /** Sleep between `sinceSats` polls (tests inject). */
  waitSatsSleep?: (ms: number) => Promise<void>;
  /** Max wait for `sinceSats` (tests inject; default {@link WAIT_SATS_TIMEOUT_MS}). */
  waitSatsTimeoutMs?: number;
  /** Poll interval for `sinceSats` (tests inject; default {@link WAIT_SATS_POLL_MS}). */
  waitSatsPollMs?: number;
  /**
   * Latest spot used to freeze a currency ask and price not-yet-invoiced fiat
   * repayment units. Omitted or a null quote: a BTC ask still posts; a fiat
   * ask is 400 and a due fiat repayment is unavailable. A throw is 503 when
   * that path needs the quote; a BTC ask still stores the typed sats.
   */
  fxSpot?: { latest(): Promise<FxSpotQuote | null> };
  /** SSH key login whose short-lived tokens this route accepts. */
  operatorLogin?: OperatorLogin | undefined;
}

const defaultPostLimiter = new PostRateLimiter();
const defaultReplyLimiter = new PostRateLimiter(REPLY_POST_CAPS);
const defaultInvoiceLimiter = new InvoiceRateLimiter();
const defaultHeartLimiter = new HeartRateLimiter();
const FIAT_GOAL_CURRENCIES = new Set<MessageRow['goalCurrency']>(['USD', 'CHF', 'EUR', 'PHP']);

/**
 * After a committed write that can make a note a public shop: create its key
 * once (S1). The HTTP response carries `shopNpub` only for a listed shop.
 * The OpenCryptoPay outbox is queued by the store write itself.
 * A failure logs `shop.nostr_key.failed` and never fails the request.
 *
 * @param deps - Route deps (shop identities and KEK).
 * @param messageId - Written note id.
 * @returns The shop npub, or `undefined` when the note has no key.
 */
async function ensureShopIdentity(
  deps: MessagesRouteDeps,
  messageId: string,
): Promise<string | undefined> {
  const kek = deps.shopKek ?? deps.nostrKek;
  if (deps.shopIdentities === undefined || kek === undefined) return undefined;
  try {
    const identity = await deps.shopIdentities.ensureListed(messageId, kek);
    return identity === undefined ? undefined : shopNpub(identity);
  } catch {
    logEvent('shop.nostr_key.failed', { messageId });
    return undefined;
  }
}

/**
 * Whether a credit note still has money out. Once any sats arrived, the note
 * stays open until every share of its repayment plan is paid. A credit that
 * never filled, whose debt cannot be priced, or that holds sats not yet
 * assigned to a giver account is open, so a later assignment cannot reopen a
 * credit that was already hidden. An early-closed fiat credit is different:
 * its frozen positive schedule alone decides whether debt remains.
 *
 * @param store - Message store.
 * @param row - Store row.
 * @returns True when the note must not be hidden.
 */
async function creditStillOpen(store: MessageStore, row: MessageRow): Promise<boolean> {
  if (row.goalRepayable !== true || row.sats <= 0) {
    return false;
  }
  if (!(row.goalFundedAt instanceof Date) || typeof row.goalTermDays !== 'number') {
    return true;
  }
  // closeCredit sets goalDebtFrozen only for fiat; the typed set also makes a
  // corrupt legacy null safely false without a nullish-only coverage branch.
  const frozenFiat = row.goalDebtFrozen === true && FIAT_GOAL_CURRENCIES.has(row.goalCurrency);
  // Unassigned sats first: a receipt assigned to a giver after this read is
  // then either still counted here or already listed as a payer below.
  if (!frozenFiat && (await store.sumUnassignedCreditSats(row.id)) > 0) {
    return true;
  }
  const payers = await store.listCreditPayers(row.id);
  const owed = payerDebtUnits(row.goalCurrency, row.goalAmount, payers);
  if (owed === 'unavailable') {
    return !frozenFiat;
  }
  const slices = repaymentSchedule(row.goalTermDays, owed);
  const parts = new Map<string, bigint>();
  for (const part of await store.listRepaymentParts(row.id)) {
    const key = `${part.dayIndex}:${part.recipientAccountId}`;
    parts.set(key, (parts.get(key) ?? 0n) + part.units);
  }
  const paid = new Set(
    (await store.listRepayments(row.id))
      .filter((item) => !parts.has(`${item.dayIndex}:${item.recipientAccountId}`))
      .map((item) => `${item.dayIndex}:${item.recipientAccountId}`),
  );
  return (
    (!frozenFiat && slices.length === 0) ||
    slices.some((slice) => {
      const key = `${slice.dayIndex}:${slice.accountId}`;
      return (parts.get(key) ?? 0n) < slice.units && !paid.has(key);
    })
  );
}

/** Resolve the account behind a request's bearer session, or `null`. */
async function authedAccount(
  deps: MessagesRouteDeps,
  header: string | undefined,
): Promise<Account | null> {
  const token = bearerToken(header);
  if (token === null) {
    return null;
  }
  return resolveSession(deps.authStore, deps.now(), token);
}

/** True when the bearer is a founder or moderator session. */
async function staffMayReadHidden(
  deps: MessagesRouteDeps,
  header: string | undefined,
): Promise<boolean> {
  const account = await authedAccount(deps, header);
  return account !== null && roleAtLeast(account.role, 'moderator');
}

/**
 * Resolve `{ id, name, role }` for a hide stamp. Same rules as `GET /hidden`.
 *
 * @param authStore - Account lookup.
 * @param row - Hidden forum row.
 * @returns Deleter object; missing account keeps the id with null name/role.
 */
async function resolveDeletedBy(
  authStore: AuthStore,
  row: MessageRow,
): Promise<{ id: string | null; name: string | null; role: AccountRole | null }> {
  if (row.deletedBy === null) {
    return { id: null, name: null, role: null };
  }
  const deleter = await authStore.getAccount(row.deletedBy);
  return deleter === undefined
    ? { id: row.deletedBy, name: null, role: null }
    : { id: deleter.id, name: deleter.name, role: deleter.role };
}

/**
 * Keep `#21GiftsShop` on an already-normalised shop-note body.
 * Empty text becomes the tag alone (photo/video-only notes).
 */
function ensureShopNoteTag(text: string): string {
  if (textHasHashtagToken(text, '21GiftsShop')) {
    return text;
  }
  return text === '' ? '#21GiftsShop' : `${text}\n\n#21GiftsShop`;
}

/**
 * Whether two shop-account snapshots are the same assignment.
 * Both absent matches. One absent does not. Only the account id counts.
 */
function shopAccountsMatch(
  a: MessageShopAccount | null | undefined,
  b: { id: string; username: string; name: string } | null,
): boolean {
  const left = a ?? null;
  if (left === null || b === null) {
    return left === b;
  }
  return left.id === b.id;
}

/** Public JSON `field` for one history row. */
function publicEditField(field: MessageEditRow['field']): 'text' | 'place' | 'shopAccount' {
  return field === 'shop_account' ? 'shopAccount' : field;
}

/** Hex UUID as stored on `message.id` (rejects values Postgres would error on). */
export const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Most pins one map read returns (`GET /places`, `GET /shops/public`). */
const MAP_PIN_LIMIT = 1000;

/** Short shared cache for the public shop list. */
const PUBLIC_SHOPS_CACHE = { 'Cache-Control': 'public, max-age=60' } as const;

/** One entry of `GET /messages/shops/public`. Nothing else may be added by accident. */
export interface PublicShopPin {
  id: string;
  name: string;
  description: string;
  lat: number;
  lng: number;
  street: string;
  houseNumber: string;
  postalCode: string;
  city: string;
  country: string;
  countryCode: string | null;
  shopNpub: string;
  photoUrl?: string;
}

/**
 * Public entry for one shop pin, or null when the pin is not listed or not
 * complete. Completeness is the OpenCryptoPay gate ({@link shopOcpPlaceInput}),
 * so this list is the same set of shops the map push publishes. The photo URL
 * is the public `GET /messages/:id/photo.<ext>` route and is present only when
 * the note has a photo.
 *
 * @param apiBase - Public API origin for the photo URL.
 * @param row - Store row.
 * @returns The allowlisted fields, or null.
 */
function publicShopPin(apiBase: string, row: ShopPinRow): PublicShopPin | null {
  if (row.shopNpub === null) return null;
  const input = shopOcpPlaceInput(row.id, row.text, row.place);
  if (input === null) return null;
  return {
    id: row.id,
    name: input.name,
    description: input.description,
    lat: input.lat,
    lng: input.lon,
    street: input.street,
    houseNumber: input.houseNumber,
    postalCode: input.postalCode,
    city: input.city,
    country: input.country,
    countryCode: placeCountryCode(row.place),
    shopNpub: row.shopNpub,
    ...(row.photoContentType === null
      ? {}
      : { photoUrl: forumPhotoUrl(apiBase, row.id, row.photoContentType) }),
  };
}

/**
 * Default sleep between `sinceSats` polls when no test inject is provided.
 *
 * @param ms - Milliseconds to wait.
 */
async function defaultWaitSatsSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Whether a live row is withheld from the public read paths (`GET /:id`,
 * photo and video bytes). A reply without an account is public only while
 * its author pubkey holds a zapper entitlement; a reply with neither an
 * account nor an author pubkey is never public. Top-level notes and rows
 * with an account are always public.
 *
 * @param deps - Message store.
 * @param row - Live message row.
 * @returns `true` when the row must answer 404 on a public read.
 */
async function withheldFromPublic(deps: MessagesRouteDeps, row: MessageRow): Promise<boolean> {
  if (row.parentId === null || row.accountId !== null) {
    return false;
  }
  return row.authorPubkey === null || !(await deps.store.isZapperPubkey(row.authorPubkey));
}

/**
 * Public photo bytes for Nostr clients. Same handler for `/photo` and
 * `/photo.jpg` (Damus only embeds URLs with an image extension). Extra stills
 * (indices 1–9) use `/photo/1.jpg` … `/photo/9.webp`.
 *
 * @param deps - Message store.
 * @param c - Request (Authorization for staff hidden reads).
 * @param id - Path id.
 * @param index - Extra still index (1–9). Omitted = photo 0 (`getPhoto`).
 * @returns 200 bytes, 404, or 503.
 */
async function serveForumPhoto(
  deps: MessagesRouteDeps,
  c: Context,
  id: string,
  index?: number,
): Promise<Response> {
  if (!MESSAGE_ID_RE.test(id)) {
    return Response.json({ error: 'Photo not found' }, { status: 404 });
  }
  try {
    const row = await deps.store.getById(id);
    if (row === undefined) {
      return Response.json({ error: 'Photo not found' }, { status: 404 });
    }
    if (
      row.deletedAt !== null &&
      !(await staffMayReadHidden(deps, c.req.header('authorization')))
    ) {
      return Response.json({ error: 'Photo not found' }, { status: 404 });
    }
    if (row.deletedAt === null && (await withheldFromPublic(deps, row))) {
      return Response.json({ error: 'Photo not found' }, { status: 404 });
    }
    const photo =
      index === undefined
        ? await deps.store.getPhoto(id)
        : await deps.store.getExtraPhoto(id, index);
    if (photo === null) {
      return Response.json({ error: 'Photo not found' }, { status: 404 });
    }
    const res = forumPhotoResponse(photo);
    if (row.deletedAt !== null) {
      res.headers.set('Cache-Control', 'private, no-store');
      res.headers.set('Vary', 'Authorization');
    }
    return res;
  } catch {
    logEvent('messages.photo.failed');
    return Response.json({ error: 'Messages are unavailable' }, { status: 503 });
  }
}

/**
 * Serve public video bytes with Range support so Damus can seek.
 *
 * Loads bytes via {@link readForumVideoBytes} (heal-on-read faststart) and
 * returns a sized `Uint8Array` body so `Content-Length` is kept. Missing /
 * empty / non-file paths are 404; unsatisfiable ranges are 416; other I/O is
 * 503.
 *
 * @param deps - Message store.
 * @param c - Request (Range header).
 * @param id - Message id.
 * @param ext - Path extension (`mp4` / `webm` / `mov`).
 * @returns 200, 206, 404, 416, or 503.
 */
async function serveForumVideo(
  deps: MessagesRouteDeps,
  c: Context,
  id: string,
  ext: 'mp4' | 'webm' | 'mov',
): Promise<Response> {
  if (!MESSAGE_ID_RE.test(id)) {
    return Response.json({ error: 'Video not found' }, { status: 404 });
  }
  try {
    const row = await deps.store.getById(id);
    const mime = row?.videoContentType ?? null;
    if (row === undefined || row.hasVideo !== true || mime === null) {
      return Response.json({ error: 'Video not found' }, { status: 404 });
    }
    if (
      row.deletedAt !== null &&
      !(await staffMayReadHidden(deps, c.req.header('authorization')))
    ) {
      return Response.json({ error: 'Video not found' }, { status: 404 });
    }
    if (row.deletedAt === null && (await withheldFromPublic(deps, row))) {
      return Response.json({ error: 'Video not found' }, { status: 404 });
    }
    if (forumVideoExt(mime) !== ext) {
      return Response.json({ error: 'Video not found' }, { status: 404 });
    }
    const path = videoFilePath(resolveMediaDir(), id, mime);
    try {
      const fileStat = await stat(path);
      if (!fileStat.isFile() || fileStat.size === 0) {
        return Response.json({ error: 'Video not found' }, { status: 404 });
      }
    } catch (err) {
      if (isPathNotFound(err)) {
        return Response.json({ error: 'Video not found' }, { status: 404 });
      }
      throw err;
    }
    const remuxed = await readForumVideoBytes(path);
    const size = remuxed.byteLength;
    if (size === 0) {
      return Response.json({ error: 'Video not found' }, { status: 404 });
    }
    const range = parseBytesRange(c.req.header('range') ?? undefined, size);
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': row.deletedAt !== null ? 'private, no-store' : 'public, max-age=86400',
      ...(row.deletedAt !== null ? { Vary: 'Authorization' } : {}),
      'Access-Control-Allow-Origin': '*',
      'Content-Disposition': `inline; filename="video.${ext}"`,
    };
    if (range.type === 'unsatisfiable') {
      headers['Content-Range'] = `bytes */${size}`;
      return new Response(null, { status: 416, headers });
    }
    const body = range.type === 'full' ? remuxed : remuxed.slice(range.start, range.end + 1);
    const status = range.type === 'full' ? 200 : 206;
    headers['Content-Length'] = String(body.byteLength);
    if (range.type === 'partial') {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    }
    return new Response(body, { status, headers });
  } catch {
    logEvent('messages.video.failed');
    return Response.json({ error: 'Messages are unavailable' }, { status: 503 });
  }
}

const GOAL_PAIR_ERROR = 'Send either goalSats or both goalCurrency and goalAmount';
const ASK_UNAVAILABLE = 'Ask amount is unavailable';
const ASK_OBLIGATION_TRUE = 'Ask obligation must be true';
const ASK_OBLIGATION_NEEDS_ASK = 'A repayment obligation needs an ask';
const ASK_TERM_RANGE = 'Ask term must be a whole number of days from 1 to 3650';
const ASK_TERM_NEEDS_REPAYABLE = 'A repayment term needs a repayable ask';
const ASK_REPAYABLE_NEEDS_TERM = 'A repayable ask needs a term in days';

/** Frozen ask stored on a top-level note. All null when there is no goal. */
interface FrozenAsk {
  goalSats: number | null;
  goalCurrency: GoalCurrency | null;
  goalAmount: string | null;
  goalAmountUsd: string | null;
  goalAmountChf: string | null;
  goalAmountEur: string | null;
  goalAmountPhp: string | null;
  goalRepayable: true | null;
  goalTermDays: number | null;
}

const NO_ASK: FrozenAsk = {
  goalSats: null,
  goalCurrency: null,
  goalAmount: null,
  goalAmountUsd: null,
  goalAmountChf: null,
  goalAmountEur: null,
  goalAmountPhp: null,
  goalRepayable: null,
  goalTermDays: null,
};

type GoalRepayableParse = { ok: true; value: true | null } | { ok: false };

/**
 * JSON `true` or multipart `"true"` is an obligation. Absent, JSON `null`,
 * or multipart empty is none. Any other value is 400.
 */
function parseGoalRepayable(value: unknown, source: 'json' | 'multipart'): GoalRepayableParse {
  if (value === undefined || value === null || (source === 'multipart' && value === '')) {
    return { ok: true, value: null };
  }
  if (source === 'json' ? value === true : value === 'true') {
    return { ok: true, value: true };
  }
  return { ok: false };
}

type GoalTermDaysParse = { ok: true; value: number | null } | { ok: false };

/**
 * JSON whole number or multipart digits in 1..3650 is a term. Absent, JSON
 * `null`, or multipart empty is none. Any other value is 400.
 */
function parseGoalTermDays(value: unknown, source: 'json' | 'multipart'): GoalTermDaysParse {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (source === 'multipart') {
    if (value === '') {
      return { ok: true, value: null };
    }
    if (typeof value === 'string' && /^\d+$/.test(value)) {
      const n = Number(value);
      if (n >= 1 && n <= 3650) {
        return { ok: true, value: n };
      }
    }
    return { ok: false };
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3650) {
    return { ok: true, value };
  }
  return { ok: false };
}

/**
 * Mark a frozen ask repayable when asked to.
 *
 * A repayable ask needs an ask. A repayable fiat ask whose typed amount
 * rounds half-up to 0 cents (below 0.005) is refused with
 * {@link ASK_UNAVAILABLE}: a fiat credit is funded only when its collected
 * cents reach the typed cents and a 0-cent goal is never reached
 * (`goalReached` in `message-store.ts`), so it would collect forever and its
 * repayment plan would never get a date.
 *
 * @param goal - Frozen ask.
 * @param repayable - `true` for a repayment obligation, else null.
 * @returns The ask with `goalRepayable`, or the 400 error text.
 */
function withGoalRepayable(
  goal: FrozenAsk,
  repayable: true | null,
): { ok: true; goal: FrozenAsk } | { ok: false; error: string } {
  if (repayable === true && goal.goalSats === null) {
    return { ok: false, error: ASK_OBLIGATION_NEEDS_ASK };
  }
  if (
    repayable === true &&
    typedFiatGoalCurrency(goal) !== null &&
    fiatAmountToCents(goal.goalAmount as string) === 0n
  ) {
    return { ok: false, error: ASK_UNAVAILABLE };
  }
  return { ok: true, goal: { ...goal, goalRepayable: repayable } };
}

function withGoalTermDays(
  goal: FrozenAsk,
  term: number | null,
): { ok: true; goal: FrozenAsk } | { ok: false; error: string } {
  if (term !== null && goal.goalRepayable !== true) {
    return { ok: false, error: ASK_TERM_NEEDS_REPAYABLE };
  }
  if (goal.goalRepayable === true && term === null) {
    return { ok: false, error: ASK_REPAYABLE_NEEDS_TERM };
  }
  return { ok: true, goal: { ...goal, goalTermDays: term } };
}

function isGoalCurrency(value: unknown): value is GoalCurrency {
  return (
    value === 'BTC' || value === 'USD' || value === 'CHF' || value === 'EUR' || value === 'PHP'
  );
}

function goalFieldPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

type GoalPair =
  | { ok: true; legacy: number | null; currency: GoalCurrency | null; amount: string | null }
  | { ok: false; error: string };

/** Legacy `goalSats` alone, or both new fields. Anything else is 400. */
function readGoalPair(legacy: number | null, currency: unknown, amount: unknown): GoalPair {
  const currencyPresent = goalFieldPresent(currency);
  const amountPresent = goalFieldPresent(amount);
  if (!currencyPresent && !amountPresent) {
    return { ok: true, legacy, currency: null, amount: null };
  }
  if (
    legacy !== null ||
    !currencyPresent ||
    !amountPresent ||
    !isGoalCurrency(currency) ||
    typeof amount !== 'string'
  ) {
    return { ok: false, error: GOAL_PAIR_ERROR };
  }
  return { ok: true, legacy: null, currency, amount };
}

function readFormGoalField(value: unknown): string | null | 'invalid' {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value !== 'string') {
    return 'invalid';
  }
  if (value.trim() === '') {
    return null;
  }
  return value;
}

function scale8(amount: string): bigint {
  const dot = amount.indexOf('.');
  const intPart = dot < 0 ? amount : amount.slice(0, dot);
  const frac = dot < 0 ? '' : amount.slice(dot + 1);
  return BigInt(intPart + frac.padEnd(8, '0'));
}

/**
 * Two-decimal form of a typed fiat amount.
 *
 * Half-up past the second place. This is the typed number, not a satoshi
 * round trip, so 5.00 stays 5.00.
 *
 * @param amount - Decimal already accepted by {@link parseTypedFiatAmount}.
 * @returns Two decimals, or `null` when the cents do not fit a safe integer.
 */
function typedTwoDecimals(amount: string): string | null {
  const dot = amount.indexOf('.');
  const intPart = dot < 0 ? amount : amount.slice(0, dot);
  const frac = dot < 0 ? '' : amount.slice(dot + 1);
  let cents: bigint;
  if (frac.length <= 2) {
    cents = BigInt(intPart + frac.padEnd(2, '0'));
  } else {
    cents = BigInt(intPart + frac.slice(0, 2));
    if (frac.charCodeAt(2) - 48 >= 5) {
      cents += 1n;
    }
  }
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return usdCentsToString(Number(cents));
}

/**
 * Whole sats for a typed fiat amount at one fiat-per-BTC rate.
 *
 * Half-up. A positive amount that rounds to 0 sats becomes 1. Unusable when
 * the rate cannot be parsed or the sats fall outside 1..{@link GOAL_SATS_MAX}.
 *
 * @param amount - Typed decimal.
 * @param fiatPerBtc - Fiat units per 1 BTC.
 * @returns Whole sats, or `null`.
 */
function satsFromSpot(amount: string, fiatPerBtc: string): number | null {
  let rateScaled: bigint;
  try {
    rateScaled = parseUsdPerBtc(fiatPerBtc);
  } catch {
    return null;
  }
  const amountScaled = scale8(amount);
  const numer = amountScaled * 100_000_000n;
  const quot = numer / rateScaled;
  const rem = numer % rateScaled;
  let sats = rem * 2n >= rateScaled ? quot + 1n : quot;
  if (sats === 0n && amountScaled > 0n) {
    sats = 1n;
  }
  if (sats < 1n || sats > BigInt(GOAL_SATS_MAX) || sats > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(sats);
}

/**
 * One fiat snapshot of a BTC ask from the spot, or null when that rate is missing.
 *
 * @param sats - Whole sats stored on the ask.
 * @param quote - Spot quote, or null.
 * @param code - Currency to price.
 * @returns Two decimals, or null.
 */
function spotFiat(sats: number, quote: FxSpotQuote | null, code: GoalFiatCode): string | null {
  if (quote === null) {
    return null;
  }
  const rate = quote.rates[code];
  if (rate === undefined) {
    return null;
  }
  try {
    return usdCentsToString(satsToUsdCents(sats, rate));
  } catch {
    return null;
  }
}

/**
 * Freeze a BTC ask. The typed amount is the whole-sat string. Each fiat
 * snapshot comes from the spot, or stays null.
 *
 * @param sats - Whole sats.
 * @param amount - Canonical whole-sat string.
 * @param quote - Spot quote, or null.
 * @returns The frozen ask.
 */
function freezeBtcAsk(sats: number, amount: string, quote: FxSpotQuote | null): FrozenAsk {
  return {
    goalSats: sats,
    goalCurrency: 'BTC',
    goalAmount: amount,
    goalAmountUsd: spotFiat(sats, quote, 'USD'),
    goalAmountChf: spotFiat(sats, quote, 'CHF'),
    goalAmountEur: spotFiat(sats, quote, 'EUR'),
    goalAmountPhp: spotFiat(sats, quote, 'PHP'),
    goalRepayable: null,
    goalTermDays: null,
  };
}

/**
 * Freeze a fiat ask. The typed currency is the typed amount, written to two
 * decimals without a satoshi round trip. The other three currencies come from
 * the same spot quote.
 *
 * @param currency - Currency the person typed.
 * @param amount - Typed decimal.
 * @param sats - Whole sats priced from that spot.
 * @param quote - Spot quote that contains the typed currency.
 * @returns The frozen ask, or null when the typed cents do not fit or the
 *   typed amount has more than twelve digits before the decimal point.
 */
function fitsGoalAmountColumn(amount: string): boolean {
  const dot = amount.indexOf('.');
  const intPart = (dot < 0 ? amount : amount.slice(0, dot)).replace(/^0+/, '');
  return intPart.length <= 12;
}

function freezeFiatAsk(
  currency: GoalFiatCode,
  amount: string,
  sats: number,
  quote: FxSpotQuote,
): FrozenAsk | null {
  const typed = typedTwoDecimals(amount);
  if (typed === null) {
    return null;
  }
  if (!fitsGoalAmountColumn(amount)) {
    return null;
  }
  const crosses = freezePosFiatCrosses(currency, amount, quote);
  return {
    goalSats: sats,
    goalCurrency: currency,
    goalAmount: amount,
    goalAmountUsd: currency === 'USD' ? typed : crosses.fiatUsd,
    goalAmountChf: currency === 'CHF' ? typed : crosses.fiatChf,
    goalAmountEur: currency === 'EUR' ? typed : crosses.fiatEur,
    goalAmountPhp: currency === 'PHP' ? typed : crosses.fiatPhp,
    goalRepayable: null,
    goalTermDays: null,
  };
}

/**
 * Read the spot once. A missing reader is a null quote. A throw is a failure.
 *
 * @param deps - Route deps.
 * @returns The quote, or a failure when the read throws.
 */
async function readAskSpot(
  deps: MessagesRouteDeps,
): Promise<{ ok: true; quote: FxSpotQuote | null } | { ok: false }> {
  if (deps.fxSpot === undefined) {
    return { ok: true, quote: null };
  }
  try {
    return { ok: true, quote: await deps.fxSpot.latest() };
  } catch {
    return { ok: false };
  }
}

type AskOutcome = { ok: true; goal: FrozenAsk } | { ok: false; status: 400 | 503; error: string };

/**
 * Freeze a top-level ask. Legacy sats skip the spot. A BTC ask still stores
 * the typed sats when the spot read throws or returns no quote. A fiat ask is
 * 503 when the read throws and 400 when the quote cannot price it. The typed
 * fiat string keeps its fraction.
 *
 * @param deps - Route deps.
 * @param legacy - Legacy whole-sat goal, or null.
 * @param currency - Ask currency, or null when the new pair is absent.
 * @param amount - Ask amount text, or null when the new pair is absent.
 * @returns The frozen ask, or the 400/503 error.
 */
async function freezeAsk(
  deps: MessagesRouteDeps,
  legacy: number | null,
  currency: GoalCurrency | null,
  amount: string | null,
): Promise<AskOutcome> {
  if (currency === null || amount === null) {
    return { ok: true, goal: { ...NO_ASK, goalSats: legacy } };
  }
  if (currency === 'BTC') {
    const canonical = canonicalGoalAmount(amount);
    if (canonical === null) {
      return { ok: false, status: 400, error: GOAL_PAIR_ERROR };
    }
    const sats = Number(canonical);
    if (!/^\d+$/.test(canonical) || !Number.isInteger(sats) || sats < 1 || sats > GOAL_SATS_MAX) {
      return { ok: false, status: 400, error: 'Goal must be a positive whole-sat amount' };
    }
    const spot = await readAskSpot(deps);
    return { ok: true, goal: freezeBtcAsk(sats, canonical, spot.ok ? spot.quote : null) };
  }
  const typed = parseTypedFiatAmount(amount);
  if (typed === null) {
    return { ok: false, status: 400, error: GOAL_PAIR_ERROR };
  }
  const spot = await readAskSpot(deps);
  if (!spot.ok) {
    return { ok: false, status: 503, error: 'Messages are unavailable' };
  }
  const rate = spot.quote === null ? undefined : spot.quote.rates[currency];
  const sats = rate === undefined || spot.quote === null ? null : satsFromSpot(typed, rate);
  if (sats === null || spot.quote === null) {
    return { ok: false, status: 400, error: ASK_UNAVAILABLE };
  }
  const goal = freezeFiatAsk(currency, typed, sats, spot.quote);
  if (goal === null) {
    return { ok: false, status: 400, error: ASK_UNAVAILABLE };
  }
  return { ok: true, goal };
}

async function frozenAskResponse(
  deps: MessagesRouteDeps,
  c: Context,
  legacy: number | null,
  currency: GoalCurrency | null,
  amount: string | null,
): Promise<{ goal: FrozenAsk } | Response> {
  const frozen = await freezeAsk(deps, legacy, currency, amount);
  if (!frozen.ok) {
    if (frozen.status === 503) {
      logEvent('messages.create.failed');
    }
    return c.json({ error: frozen.error }, frozen.status);
  }
  return { goal: frozen.goal };
}

/** A top-level shop note must name its 21.gifts account. */
const SHOP_ACCOUNT_REQUIRED = 'A shop note needs a shop account';

/**
 * Resolve `shopUsername` before a note is created.
 *
 * Omitted, null, blank, or only `@` means no assignment. A non-blank value
 * is only valid on a top-level shop note. Unknown and unusable handles fail
 * before `persistForumPost`. A top-level shop note with no assignment is
 * rejected afterwards by {@link shopAccountRequiredProblem}, after the pin
 * checks.
 *
 * @param deps - Auth store used for the username lookup.
 * @param text - Normalised note body.
 * @param parentId - Reply parent, or null for a top-level note.
 * @param raw - JSON or multipart `shopUsername`, or undefined when omitted.
 * @returns The account snapshot, null when unset, or a 400/404 error.
 */
async function postedShopAccount(
  deps: MessagesRouteDeps,
  text: string,
  parentId: string | null,
  raw: unknown,
): Promise<
  | { ok: true; snapshot: { id: string; username: string; name: string } | null }
  | { ok: false; status: 400 | 404; error: string }
> {
  if (raw === undefined || raw === null) {
    return { ok: true, snapshot: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, status: 400, error: 'Username is not valid' };
  }
  const trimmed = raw.trim().replace(/^@/, '');
  if (trimmed === '') {
    return { ok: true, snapshot: null };
  }
  if (parentId !== null || !textHasHashtagToken(text, '21GiftsShop')) {
    return { ok: false, status: 400, error: 'Only a shop note can set a shop account' };
  }
  const normalized = normalizeUsername(trimmed);
  if (normalized === null) {
    return { ok: false, status: 400, error: 'Username is not valid' };
  }
  const found = await deps.authStore.getAccountByUsername(normalized);
  if (found === undefined) {
    return { ok: false, status: 404, error: 'No account with that username' };
  }
  const storedUsername = found.username;
  if (typeof storedUsername !== 'string' || storedUsername.trim() === '') {
    return { ok: false, status: 404, error: 'No account with that username' };
  }
  return {
    ok: true,
    snapshot: { id: found.id, username: storedUsername, name: found.name ?? '' },
  };
}

/**
 * Shop-pin completeness for create. A top-level shop note needs a pin,
 * because the shop name is the pin label. A missing pin is
 * {@link SHOP_NAME_REQUIRED}. A pin must pass {@link shopPlaceProblem} and
 * then {@link shopTextProblem}. Replies and notes that are not shops skip
 * this. A non-shop pin may still omit its label.
 *
 * @param text - Normalised forum text.
 * @param parentId - Reply parent, or `null` for top-level.
 * @param place - Parsed pin, or `null`.
 * @returns A fixed English error, or `null` when the note may be stored.
 */
function shopPinRegistrationProblem(
  text: string,
  parentId: string | null,
  place: ForumPlace | null,
): string | null {
  if (parentId !== null || !textHasHashtagToken(text, '21GiftsShop')) {
    return null;
  }
  if (place === null) {
    return SHOP_NAME_REQUIRED;
  }
  return shopPlaceProblem(place) ?? shopTextProblem(text, place);
}

/**
 * Shop-account requirement for create. Runs after the pin checks, so an
 * incomplete pin is still reported first. A note that is not a top-level
 * shop keeps a missing account as "store nothing".
 *
 * @param text - Normalised forum text.
 * @param parentId - Reply parent, or `null` for top-level.
 * @param snapshot - Resolved shop account, or `null` when unset.
 * @returns {@link SHOP_ACCOUNT_REQUIRED}, or `null` when the note may be stored.
 */
function shopAccountRequiredProblem(
  text: string,
  parentId: string | null,
  snapshot: { id: string; username: string; name: string } | null,
): string | null {
  if (parentId !== null || snapshot !== null || !textHasHashtagToken(text, '21GiftsShop')) {
    return null;
  }
  return SHOP_ACCOUNT_REQUIRED;
}

/**
 * Multipart structured address. All five fields blank means no address.
 * Any present field requires all five (same `Place address is invalid`).
 *
 * @param form - Multipart body.
 * @returns `undefined` when every field is blank, otherwise an object for
 *   {@link normalizePlace}.
 */
function multipartPlaceAddress(form: FormData): unknown {
  const street = form.get('placeStreet');
  const houseNumber = form.get('placeHouseNumber');
  const postalCode = form.get('placePostalCode');
  const city = form.get('placeCity');
  const country = form.get('placeCountry');
  const blank = (raw: unknown): boolean =>
    raw === null || (typeof raw === 'string' && raw.trim() === '');
  if (blank(street) && blank(houseNumber) && blank(postalCode) && blank(city) && blank(country)) {
    return undefined;
  }
  return { street, houseNumber, postalCode, city, country };
}

/** The two forum note budgets: top-level notes and replies. */
interface ForumPostLimiters {
  /** Top-level notes (`parentId` null). */
  topLevel: PostRateLimiter;
  /** Replies (`parentId` set). */
  reply: PostRateLimiter;
}

/**
 * `Retry-After` seconds for a forum 429: 1 when the 1-second burst window
 * (or a heart's per-note cooldown) refused, otherwise 10.
 *
 * @param refusal - Window that refused the attempt.
 * @returns Header value.
 */
function retryAfterFor(refusal: RateRefusal): string {
  return refusal === 'burst' ? '1' : '10';
}

/**
 * Media collapse → note limiter (top-level or reply budget; skipped for a
 * {@link forumRateLimitExempt} account) → create → optional {@link notifyForumPost}
 * (every account except the actor and except mention account ids on the
 * created row; no-op when the actor is the official platform account) for a
 * top-level note, or {@link notifyForumReply} (same skip) when `parentId`
 * is set. Web Push still uses `pushStore` subscriptions.
 * Shared by JSON and multipart after body parse / normalize / decode.
 *
 * @param deps - Store, clock, optional push / spend ping / notification stores.
 * @param limiters - Top-level and reply note limiters; `parentId` picks one.
 * @param c - Request context (JSON / headers).
 * @param account - Authenticated account.
 * @param authorName - Display name snapshot.
 * @param text - Normalised forum text.
 * @param parentId - Reply parent, or `null` for top-level (multipart is always null).
 * @param photo - Optional decoded photo / poster.
 * @param video - Optional decoded video.
 * @param extraPhotos - Optional extra stills (indices 1..n). Omit when empty.
 * @param goal - Frozen ask. Default is no goal. Stored null when `parentId` is set.
 *   `goalRepayable` is `true` or null; `goalTermDays` is 1..3650 or null;
 *   replies store null.
 * @param place - Optional map pin for a top-level note. Default `null`.
 *   Stored as `null` when `parentId` is set.
 * @param shopAccount - Optional shop assignment for a new top-level shop
 *   note. Default `null`. Stored on the same insert as the note. Not applied
 *   on a media replay, and not written as edit history.
 * @param ownParent - True when `account` wrote the parent note. A text-only
 *   reply below verified is then unpaid: a wallet cannot pay itself. Default
 *   `false`.
 * @returns 200 / 403 (unpaid text-only below verified, except a reply on the
 *   own note) / 409 (same live media, different pin) / 429 / 503.
 */
async function persistForumPost(
  deps: MessagesRouteDeps,
  limiters: ForumPostLimiters,
  c: Context,
  account: Account,
  authorName: string,
  text: string,
  parentId: string | null,
  photo?: ForumPhoto,
  video?: ForumVideo,
  extraPhotos?: readonly ForumPhoto[],
  goal: FrozenAsk = NO_ASK,
  place: ForumPlace | null = null,
  shopAccount: { id: string; username: string; name: string } | null = null,
  ownParent = false,
): Promise<Response> {
  const extras = video !== undefined ? [] : [...(extraPhotos ?? [])];
  if (photo !== undefined || video !== undefined) {
    const fp =
      video !== undefined
        ? forumContentFingerprint(text, video.bytes)
        : extras.length > 0
          ? forumContentFingerprint(
              text,
              photo!.bytes,
              extras.map((item) => item.bytes),
            )
          : forumContentFingerprint(text, photo!.bytes);
    try {
      const existing = await deps.store.findLiveByAccountContent(account.id, parentId, fp);
      if (existing !== undefined) {
        if (!placesMatch(existing.place ?? null, place)) {
          return c.json({ error: 'A live note with this media already exists' }, 409);
        }
        const attached = await attachHeartStats(
          (ids, viewer) => deps.store.heartStats(ids, viewer),
          account.id,
          [
            serializeMessage(
              existing,
              messagePay(existing, account, deps.lnurlServer),
              account.role,
              undefined,
              true,
              undefined,
            ),
          ],
        );
        const body = attached[0];
        /* v8 ignore next 3 -- attachHeartStats returns one object per input */
        if (body === undefined) {
          throw new Error('attachHeartStats returned no message');
        }
        return c.json(body, 200);
      }
    } catch {
      logEvent('messages.create.failed');
      return c.json({ error: 'Messages are unavailable' }, 503);
    }
  }
  // Below verified, a text-only note is unpaid. Only a first top-level post is free,
  // and a reply on the member's own note: a wallet cannot pay itself.
  const unpaidBelowVerified =
    !roleAtLeast(account.role, 'verified') && photo === undefined && video === undefined;
  if (unpaidBelowVerified && parentId !== null && !ownParent) {
    return c.json({ error: 'A reply needs a Bitcoin payment' }, 403);
  }
  const firstPost = unpaidBelowVerified && parentId === null;
  const profileNoteId = account.profileMessageId ?? null;
  if (firstPost) {
    try {
      if (await deps.store.accountHasTopLevelPost(account.id, profileNoteId)) {
        return c.json({ error: 'A post needs a Bitcoin payment' }, 403);
      }
    } catch {
      logEvent('messages.create.failed');
      return c.json({ error: 'Messages are unavailable' }, 503);
    }
  }
  const limiter = parentId === null ? limiters.topLevel : limiters.reply;
  const refusal = forumRateLimitExempt(account) ? null : limiter.check(account.id, deps.now());
  if (refusal !== null) {
    logEvent('messages.rate_limited', { accountId: account.id });
    c.header('Retry-After', retryAfterFor(refusal));
    return c.json({ error: 'Too many messages' }, 429);
  }
  const id = crypto.randomUUID();
  const mentions: { accountId: string; username: string }[] = [];
  for (const username of mentionUsernames(text)) {
    const marked = await deps.authStore.getAccountByUsername(username);
    if (marked !== undefined) {
      mentions.push({ accountId: marked.id, username });
    }
  }
  const row: MessageRow = {
    id,
    accountId: account.id,
    name: authorName,
    text,
    mentions,
    createdAt: new Date(deps.now()),
    hasPhoto: photo !== undefined,
    hasVideo: video !== undefined,
    videoContentType: video === undefined ? null : video.contentType,
    ...unsignedNostrDefaults(),
    parentId,
    goalSats: parentId === null ? goal.goalSats : null,
    goalRepayable: parentId === null ? goal.goalRepayable : null,
    goalTermDays: parentId === null ? goal.goalTermDays : null,
    goalCurrency: parentId === null ? goal.goalCurrency : null,
    goalAmount: parentId === null ? goal.goalAmount : null,
    goalAmountUsd: parentId === null ? goal.goalAmountUsd : null,
    goalAmountChf: parentId === null ? goal.goalAmountChf : null,
    goalAmountEur: parentId === null ? goal.goalAmountEur : null,
    goalAmountPhp: parentId === null ? goal.goalAmountPhp : null,
    place: parentId === null ? place : null,
    ...(parentId === null && shopAccount !== null ? { shopAccount } : {}),
  };
  try {
    const created = firstPost
      ? await deps.store.createFirstPost(row, profileNoteId)
      : extras.length > 0
        ? await deps.store.create(row, photo, video, extras)
        : photo === undefined && video === undefined
          ? await deps.store.create(row)
          : await deps.store.create(row, photo, video);
    if (created === undefined) {
      // Another top-level note landed between the check and the insert.
      return c.json({ error: 'A post needs a Bitcoin payment' }, 403);
    }
    const isReplay = created.id !== id;
    const excludeAccountIds = [
      ...new Set(
        (created.mentions ?? [])
          .filter((mark) => mark.accountId !== account.id)
          .map((mark) => mark.accountId),
      ),
    ];
    if (!isReplay && parentId === null) {
      try {
        await notifyForumPost({
          account,
          created,
          auth: deps.authStore,
          ...(deps.notificationStore === undefined
            ? {}
            : { notifications: deps.notificationStore }),
          ...(deps.pushStore === undefined ? {} : { pushStore: deps.pushStore }),
          /* v8 ignore next 5 -- createApp always injects conversationStore */
          ...(deps.conversationStore === undefined
            ? {}
            : {
                inboxUnreadCount: inboxUnreadCountFor(deps.conversationStore, deps.authStore),
              }),
          ...(excludeAccountIds.length === 0 ? {} : { excludeAccountIds }),
        });
      } catch {
        logEvent('push.enqueue.failed');
      }
    }
    const lnurlServer = deps.lnurlServer;
    const spendAddress =
      lnurlServer === undefined
        ? null
        : /* v8 ignore next -- forum.post already required a verified wallet and a username */
          (receivingAddress(account, lnurlServer)?.address ?? null);
    if (
      !isReplay &&
      parentId === null &&
      lnurlServer !== undefined &&
      spendAddress !== null &&
      deps.spendPing !== undefined
    ) {
      await syncWelcomePing({
        spendPing: deps.spendPing,
        messages: deps.store,
        auth: deps.authStore,
        gifts: deps.giftStore,
        account,
        lnurlServer,
      });
      try {
        const { grant, eligible, reason } = await loadPayoutEligibility(
          deps.fundingStore ?? new InMemoryFundingStore(),
          deps.authStore,
          account,
          deps.now(),
          deps.recoveryShareRequiredFrom ?? null,
          deps.walletTransfers,
          undefined,
          undefined,
          {
            ...(deps.rosterStore === undefined ? {} : { roster: deps.rosterStore }),
            ...(deps.fxSpot === undefined ? {} : { fxSpot: deps.fxSpot }),
            address: spendAddress,
          },
        );
        if (!eligible) {
          logEvent('spend.ping.skipped', { reason: reason ?? 'not_eligible' });
        } else if (
          created.hasPhoto === true ||
          created.hasVideo === true ||
          Number(created.photoCount) > 0
        ) {
          await deps.spendPing.ping(
            spendAddress,
            created.id,
            'daily',
            effectiveStatus(grant, deps.now()),
          );
        } else {
          logEvent('spend.ping.skipped', { reason: 'no_media' });
        }
      } catch {
        logEvent('spend.ping.failed');
      }
    }
    if (!isReplay && parentId !== null) {
      try {
        await notifyForumReply({
          messages: deps.store,
          account,
          created,
          parentId,
          auth: deps.authStore,
          ...(deps.notificationStore === undefined
            ? {}
            : { notifications: deps.notificationStore }),
          ...(deps.pushStore === undefined ? {} : { pushStore: deps.pushStore }),
          /* v8 ignore next 5 -- createApp always injects conversationStore */
          ...(deps.conversationStore === undefined
            ? {}
            : {
                inboxUnreadCount: inboxUnreadCountFor(deps.conversationStore, deps.authStore),
              }),
          ...(excludeAccountIds.length === 0 ? {} : { excludeAccountIds }),
        });
      } catch {
        logEvent('messages.reply.notify.failed');
      }
    }
    if (!isReplay && (created.mentions ?? []).length > 0) {
      try {
        let isActive = created.sats > 0;
        let threadId = created.id;
        if (parentId !== null) {
          const parent = await deps.store.getById(parentId);
          isActive = parent !== undefined && parent.sats > 0;
          threadId = parent?.id ?? parentId;
        }
        await notifyForumMentions({
          account,
          created,
          parentId: threadId,
          isActive,
          auth: deps.authStore,
          ...(deps.notificationStore === undefined
            ? {}
            : { notifications: deps.notificationStore }),
          ...(deps.pushStore === undefined ? {} : { pushStore: deps.pushStore }),
          ...(deps.conversationStore === undefined
            ? {}
            : {
                inboxUnreadCount: inboxUnreadCountFor(deps.conversationStore, deps.authStore),
              }),
        });
      } catch {
        logEvent('messages.mention.notify.failed');
      }
    }
    const published = created;
    if (!isReplay) {
      const npub = await ensureShopIdentity(deps, published.id);
      if (npub !== undefined) published.shopNpub = npub;
    }
    const attached = await attachHeartStats(
      (ids, viewer) => deps.store.heartStats(ids, viewer),
      account.id,
      [
        serializeMessage(
          published,
          messagePay(published, account, deps.lnurlServer),
          account.role,
          undefined,
          true,
          undefined,
        ),
      ],
    );
    const body = attached[0];
    /* v8 ignore next 3 -- attachHeartStats returns one object per input */
    if (body === undefined) {
      throw new Error('attachHeartStats returned no message');
    }
    return c.json(body, 200);
  } catch (err) {
    if (err instanceof Error && err.message === 'place conflicts with live media') {
      return c.json({ error: 'A live note with this media already exists' }, 409);
    }
    logEvent('messages.create.failed');
    return c.json({ error: 'Messages are unavailable' }, 503);
  }
}

/**
 * `POST /messages` as multipart (`video` file + optional `poster` + `text`).
 * Always top-level (`parentId` null). Applies media collapse and the top-level
 * note limiter after form parse (same order as JSON).
 *
 * @param deps - Store and clock.
 * @param limiters - Top-level and reply note limiters.
 * @param c - Request.
 * @param account - Authenticated account (already named).
 * @param authorName - Display name snapshot.
 * @returns 200 / 400 / 429 / 503.
 */
async function postMultipartMessage(
  deps: MessagesRouteDeps,
  limiters: ForumPostLimiters,
  c: Context,
  account: Account,
  authorName: string,
): Promise<Response> {
  const form = await c.req.formData();
  /* v8 ignore next -- form.get is string or File */
  const rawText = String(form.get('text') ?? '');
  const text = normalizeForumText(rawText);
  if (text === null) {
    return c.json({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` }, 400);
  }
  const videoPart = form.get('video');
  let video: ForumVideo | undefined;
  if (videoPart instanceof File && videoPart.size > 0) {
    if (videoPart.size > MESSAGE_VIDEO_MAX_BYTES) {
      return c.json({ error: 'Video must be an MP4, WebM, or MOV under 32 MiB' }, 400);
    }
    const decoded = decodeForumVideo(new Uint8Array(await videoPart.arrayBuffer()));
    if (decoded === null) {
      return c.json({ error: 'Video must be an MP4, WebM, or MOV under 32 MiB' }, 400);
    }
    video = decoded;
  }
  const posterPart = form.get('poster');
  let photo: ForumPhoto | undefined;
  if (posterPart instanceof File && posterPart.size > 0) {
    if (posterPart.size > MESSAGE_PHOTO_MAX_BYTES) {
      return c.json({ error: 'Poster must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
    }
    const raw = new Uint8Array(await posterPart.arrayBuffer());
    const decoded = decodeForumPhoto('image/jpeg', Buffer.from(raw).toString('base64'));
    if (decoded === null) {
      return c.json({ error: 'Poster must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
    }
    photo = decoded;
  }
  if (text === '' && photo === undefined && video === undefined) {
    return c.json(
      { error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters or include a photo or video` },
      400,
    );
  }
  const rawGoal = form.get('goalSats');
  let legacySats: number | null = null;
  if (rawGoal !== null && rawGoal !== '') {
    if (typeof rawGoal !== 'string' || !/^\d+$/.test(rawGoal)) {
      return c.json({ error: 'Goal must be a positive whole-sat amount' }, 400);
    }
    const parsedGoal = Number(rawGoal);
    if (parsedGoal < 1 || parsedGoal > GOAL_SATS_MAX) {
      return c.json({ error: 'Goal must be a positive whole-sat amount' }, 400);
    }
    legacySats = parsedGoal;
  }
  const currencyField = readFormGoalField(form.get('goalCurrency'));
  const amountField = readFormGoalField(form.get('goalAmount'));
  if (currencyField === 'invalid' || amountField === 'invalid') {
    return c.json({ error: GOAL_PAIR_ERROR }, 400);
  }
  const shaped = readGoalPair(legacySats, currencyField, amountField);
  if (!shaped.ok) {
    return c.json({ error: shaped.error }, 400);
  }
  let place: ForumPlace | null = null;
  const placeLat = form.get('placeLat');
  const placeLng = form.get('placeLng');
  const placeLabel = form.get('placeLabel');
  const latParsed = parseMultipartCoord(placeLat);
  const lngParsed = parseMultipartCoord(placeLng);
  const latMissing = latParsed === 'missing';
  const lngMissing = lngParsed === 'missing';
  const address = multipartPlaceAddress(form);
  if (latMissing && lngMissing && address !== undefined) {
    return c.json({ error: 'Place must be a latitude and longitude' }, 400);
  }
  if (!latMissing || !lngMissing) {
    if (latMissing || lngMissing || latParsed === 'invalid' || lngParsed === 'invalid') {
      return c.json({ error: 'Place must be a latitude and longitude' }, 400);
    }
    const parsedPlace = normalizePlace({
      lat: latParsed,
      lng: lngParsed,
      ...(placeLabel === null || placeLabel === '' ? {} : { label: placeLabel }),
      ...(address === undefined ? {} : { address }),
    });
    if (!parsedPlace.ok) {
      return c.json({ error: parsedPlace.error }, 400);
    }
    place = parsedPlace.value;
  }
  const repayableParsed = parseGoalRepayable(form.get('goalRepayable'), 'multipart');
  if (!repayableParsed.ok) {
    return c.json({ error: ASK_OBLIGATION_TRUE }, 400);
  }
  const termParsed = parseGoalTermDays(form.get('goalTermDays'), 'multipart');
  if (!termParsed.ok) {
    return c.json({ error: ASK_TERM_RANGE }, 400);
  }
  const frozen = await frozenAskResponse(deps, c, shaped.legacy, shaped.currency, shaped.amount);
  if (frozen instanceof Response) {
    return frozen;
  }
  const obligated = withGoalRepayable(frozen.goal, repayableParsed.value);
  if (!obligated.ok) {
    return c.json({ error: obligated.error }, 400);
  }
  const termed = withGoalTermDays(obligated.goal, termParsed.value);
  if (!termed.ok) {
    return c.json({ error: termed.error }, 400);
  }
  const rawShop = form.get('shopUsername');
  const shopParsed = await postedShopAccount(
    deps,
    text,
    null,
    rawShop === null ? undefined : rawShop,
  );
  if (!shopParsed.ok) {
    return c.json({ error: shopParsed.error }, shopParsed.status);
  }
  const shopProblem = shopPinRegistrationProblem(text, null, place);
  if (shopProblem !== null) {
    return c.json({ error: shopProblem }, 400);
  }
  const shopAccountMissing = shopAccountRequiredProblem(text, null, shopParsed.snapshot);
  if (shopAccountMissing !== null) {
    return c.json({ error: shopAccountMissing }, 400);
  }
  return persistForumPost(
    deps,
    limiters,
    c,
    account,
    authorName,
    text,
    null,
    photo,
    video,
    undefined,
    termed.goal,
    place,
    shopParsed.snapshot,
  );
}

/** Body schema for posting a forum message (text and/or photo; optional reply / goal). */
const postBody = z
  .object({
    text: z.string().optional(),
    inReplyTo: z.string().optional(),
    goalSats: z.number().int().positive().max(GOAL_SATS_MAX).nullish(),
    goalCurrency: z.unknown().nullish(),
    goalAmount: z.unknown().nullish(),
    goalRepayable: z.unknown().nullish(),
    goalTermDays: z.unknown().nullish(),
    place: z.unknown().nullish(),
    shopUsername: z.unknown().nullish(),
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
  })
  .refine(
    (body) =>
      body.text !== undefined ||
      body.photo !== undefined ||
      (Array.isArray(body.photos) && body.photos.length > 0),
  );

/** Body schema for a note invoice. Optional `text` is the NIP-57 comment. */
const invoiceBody = z.object({
  sats: z.number().int().positive(),
  text: z.string().optional(),
  amountUsd: z.string().nullable().optional(),
  amountChf: z.string().nullable().optional(),
  amountEur: z.string().nullable().optional(),
  amountPhp: z.string().nullable().optional(),
  heart: z.boolean().optional(),
});

const translateBody = z.object({
  target: z.enum(['en', 'de', 'es', 'fil']),
});

/**
 * Build the `/messages` route group.
 *
 * Mounted at `/messages` so the public paths are `GET /messages`,
 * `POST /messages` (JSON photo or multipart `video` + optional `poster`,
 * optional `goalSats` whole-sat ask on a top-level note; optional
 * `goalRepayable` and `goalTermDays` on that ask; replies 400),
 * `GET /messages/places` (live top-level map pins, each with the `countryCode` of
 * its coordinates), public `GET /messages/shops/public` (no session; listed,
 * complete shop pins only, allowlisted fields, a public cache of 60
 * seconds), optional `?country=` on signed-in `GET /messages` (notes
 * pinned in that ISO 3166-1 alpha-2 country),
 * `GET /messages/compose-target` (platform profile note for a 1-sat write, plus
 * `firstPostFree` while the caller has no top-level note besides its profile note),
 * `GET /messages/:id/photo` (and `.jpg` / `.jpeg` / `.png` / `.webp`),
 * `GET /messages/:id/video.mp4|.webm|.mov`, public `GET /messages/:id/replies`
 * (`accountId` when the stored author id is non-null, plus `hearts` with each
 * sender and exact sat amount), staff `DELETE /messages/:id` (soft-hide)
 * plus best-effort NIP-09 and Cloudflare media purge when publisher+kek are
 * set),
 * staff `GET /messages/hidden` (moderator session log), public
 * `GET /messages/stats` (no session; living notes and replies as one count),
 * public `GET /messages/:id` (optional `?sinceSats=` non-negative integer
 * long-polls until `sats` is strictly greater; optional `?sinceReceivedSats=`
 * long-polls a live reply until `receivedSats` is strictly greater, ignored on
 * a top-level note; timeout still returns 200 with the current body; invalid
 * value 400), `POST /messages/:id/invoice`, and
 * `POST /:id/translate` / `POST /messages/:id/translate`.
 * Photo, video, replies, DELETE, `GET /stats`, `GET /hidden`, `GET /places`,
 * `GET /shops/public`, `GET /:id/external-posts`, `GET /:id/external-shops`, `GET /:id/external-credits`, and `GET /:id/external-replies` register before the public single-note `GET /:id`. Soft-hidden rows (`deletedAt`) are omitted from
 * lists and 404 on unsigned/non-staff reads; a founder/moderator session may
 * GET the hidden permalink, its replies (including hidden children), and
 * photo/video bytes. `getById` still returns hidden rows for workers. Public
 * `GET /:id` of a live reply with `accountId` null returns 200 with
 * `via: 'nostr'` only while its `authorPubkey` holds a zapper entitlement
 * (`isZapperPubkey`); without the entitlement, or with neither an account
 * nor an author pubkey, it is 404, and the photo and video routes answer
 * 404 for the same live rows. Top-level Damus-only notes stay 200. Public
 * `GET /:id/replies` lists live children with either an account or an
 * author pubkey that is a recorded zapper; Bearer is optional (`accountId`
 * whenever the stored author id is non-null, with or without a session).
 * Staff hide retracts in-app notifications
 * for the note and its direct children. Deleting an external row
 * (`accountId` null with `authorPubkey` set) also blocks that pubkey,
 * soft-hides its other live external rows, and logs
 * `messages.external.blocked` with the target `messageId` and total
 * `hidden` count.
 *
 * @param deps - Message store, auth store, clock, optional `pushStore` /
 * `notificationStore` / `conversationStore` / `nostrPublisher` / `env`,
 * optional `translationStore` (default `InMemoryTranslationStore`), and
 * test injects `waitSatsSleep` / `waitSatsTimeoutMs` / `waitSatsPollMs`
 * (defaults `defaultWaitSatsSleep` / `WAIT_SATS_TIMEOUT_MS` /
 * `WAIT_SATS_POLL_MS`), and the optional `lnurlServer` and `sparkInvoices`.
 * @returns A Hono app with `GET /`, `POST /`, `GET /compose-target`,
 * `GET /places`, `GET /:id/photo` plus `.jpg` / `.jpeg` / `.png` / `.webp`,
 * `GET /:id/video.mp4|.webm|.mov`, public `GET /:id/replies` (`accountId` when
 * the stored author id is non-null and `hearts` senders with exact sats),
 * `DELETE /:id`, staff `PATCH /:id/place`,
 * staff `PATCH /:id/shop-account`, staff `PATCH /:id/text`, staff
 * `PATCH /:id/photos`, and staff `GET /:id/edits` (moderator session; no `forum.read`),
 * staff `GET /hidden` (moderator session; no `forum.read`), public
 * `GET /:id` (optional `?sinceSats=` / `?sinceReceivedSats=`), and
 * `POST /:id/invoice`, `POST /:id/translate`, and public `GET /stats`.
 */
/**
 * Unsigned `GET /messages` window: `mode=active` only, first 200 raw rows.
 *
 * A cursor that points at the 200th row is 401. A cursor whose id is gone
 * continues at the first row strictly older than its timestamp, or is 401
 * when nothing in the window is older. Anything other than `mode=active`
 * without a hashtag or a country is 401.
 * Malformed limit or cursor stays 400.
 *
 * @param deps - Route collaborators.
 * @param c - Hono context (no bearer).
 * @returns The public page, 400, or 401.
 */
async function servePublicActiveList(deps: MessagesRouteDeps, c: Context): Promise<Response> {
  if (
    c.req.query('mode') !== 'active' ||
    c.req.query('hashtag') !== undefined ||
    c.req.query('country') !== undefined
  ) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const limitQuery = c.req.query('limit');
  let limit: number;
  if (limitQuery === undefined) {
    limit = MESSAGE_LIST_LIMIT;
  } else if (/^\d+$/.test(limitQuery)) {
    const n = Number(limitQuery);
    if (n < 1 || n > MESSAGE_LIST_LIMIT) {
      return c.json({ error: 'Invalid limit' }, 400);
    }
    limit = n;
  } else {
    return c.json({ error: 'Invalid limit' }, 400);
  }
  const cursorQuery = c.req.query('cursor');
  let cursorId: string | null = null;
  let cursorAtMs = Number.NaN;
  if (cursorQuery !== undefined) {
    const decoded = decodeMessageFeedCursor(cursorQuery);
    if (decoded === null || decoded.k !== 't' || !MESSAGE_ID_RE.test(decoded.i)) {
      return c.json({ error: 'Invalid cursor' }, 400);
    }
    cursorId = decoded.i;
    cursorAtMs = Date.parse(decoded.c);
  }
  try {
    const staffAccountIds = new Set(await deps.authStore.listStaffAccountIds());
    const rows = await deps.store.listFeed({
      limit: MESSAGE_LIST_LIMIT + 1,
      mode: 'active',
      cursor: null,
      staffAccountIds,
    });
    const window = rows.slice(0, MESSAGE_LIST_LIMIT);
    const more = rows.length > MESSAGE_LIST_LIMIT;
    let start = 0;
    if (cursorId !== null) {
      const index = window.findIndex((row) => row.id === cursorId);
      if (index === MESSAGE_LIST_LIMIT - 1) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      if (index >= 0) {
        start = index + 1;
      } else {
        const older = window.findIndex((row) => row.createdAt.getTime() < cursorAtMs);
        if (older < 0) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        start = older;
      }
    }
    const page = window.slice(start, start + limit);
    const maybeKept = await Promise.all(
      page.map(async (row) => {
        const kept = await dropMissingVideoRow(deps.store, row);
        return kept === null ? null : { ...kept, replyCount: row.replyCount };
      }),
    );
    const kept = maybeKept.filter((row): row is NonNullable<typeof row> => row !== null);
    const authors = await Promise.all(
      kept.map((row) =>
        row.accountId === null
          ? Promise.resolve(undefined)
          : deps.authStore.getAccount(row.accountId),
      ),
    );
    const messages = await attachHeartStats(
      (ids, viewer) => deps.store.heartStats(ids, viewer),
      null,
      kept.map((row, i) => {
        const author = authors[i];
        const pay = messagePay(row, author, deps.lnurlServer);
        const role = row.accountId === null ? undefined : (author?.role ?? 'basis');
        return serializeMessage(row, pay, role, row.replyCount, true, undefined);
      }),
    );
    const last = page[page.length - 1];
    const anchor = kept.length > 0 ? kept[kept.length - 1] : last;
    let nextCursor: string | undefined;
    if (anchor !== undefined) {
      const lastIndex = window.findIndex((row) => row.id === anchor.id);
      const pageFull = page.length === limit;
      const reachesEnd = lastIndex === window.length - 1;
      const includesBoundary = lastIndex === MESSAGE_LIST_LIMIT - 1;
      if ((pageFull && !reachesEnd) || (includesBoundary && more)) {
        nextCursor = encodeMessageFeedCursor({
          k: 't',
          c: anchor.createdAt.toISOString(),
          i: anchor.id,
        });
      }
    }
    return c.json(nextCursor === undefined ? { messages } : { messages, nextCursor }, 200);
  } catch {
    logEvent('messages.list.failed');
    return c.json({ error: 'Messages are unavailable' }, 503);
  }
}

/**
 * Build the `/messages` route group.
 *
 * `GET /` with no Authorization header and `mode=active` and no hashtag is
 * the public window (`servePublicActiveList`). Any present Authorization
 * header must be a live session, or the response is 401. A session still
 * needs `forum.read`.
 *
 * @param deps - Stores, clock, optional push, notification, and inbox
 * dependencies, and the optional `lnurlServer` and `sparkInvoices` for
 * wallet-backed recipients.
 * @returns Hono app mounted at `/messages`.
 */
export function messagesRoutes(deps: MessagesRouteDeps): Hono {
  const limiters: ForumPostLimiters = {
    topLevel: deps.postLimiter ?? defaultPostLimiter,
    reply: deps.replyLimiter ?? defaultReplyLimiter,
  };
  const invoiceLimiter = deps.invoiceLimiter ?? defaultInvoiceLimiter;
  const heartLimiter = deps.heartLimiter ?? defaultHeartLimiter;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const translationStore = deps.translationStore ?? new InMemoryTranslationStore();

  return new Hono()
    .get('/', async (c) => {
      const header = c.req.header('authorization');
      if (header === undefined) {
        return servePublicActiveList(deps, c);
      }
      const token = bearerToken(header);
      const account =
        token === null ? null : await resolveSession(deps.authStore, deps.now(), token);
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const gate = requireAction(account, 'forum.read');
      if (!gate.ok) {
        return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: gate.missing }, 409);
      }
      const modeQuery = c.req.query('mode');
      let mode: ForumFeedMode;
      if (modeQuery === undefined) {
        mode = 'all';
      } else if (
        modeQuery === 'all' ||
        modeQuery === 'active' ||
        modeQuery === 'unpaid' ||
        modeQuery === 'popular'
      ) {
        mode = modeQuery;
      } else {
        return c.json({ error: 'Invalid mode' }, 400);
      }
      const limitQuery = c.req.query('limit');
      let limit: number;
      if (limitQuery === undefined) {
        limit = MESSAGE_LIST_LIMIT;
      } else if (/^\d+$/.test(limitQuery)) {
        const n = Number(limitQuery);
        if (n < 1 || n > MESSAGE_LIST_LIMIT) {
          return c.json({ error: 'Invalid limit' }, 400);
        }
        limit = n;
      } else {
        return c.json({ error: 'Invalid limit' }, 400);
      }
      const cursorQuery = c.req.query('cursor');
      let cursor: MessageFeedQuery['cursor'] = null;
      if (cursorQuery !== undefined) {
        const decoded = decodeMessageFeedCursor(cursorQuery);
        if (decoded === null) {
          return c.json({ error: 'Invalid cursor' }, 400);
        }
        if (!MESSAGE_ID_RE.test(decoded.i)) {
          return c.json({ error: 'Invalid cursor' }, 400);
        }
        if (mode === 'popular') {
          if (decoded.k !== 's') {
            return c.json({ error: 'Invalid cursor' }, 400);
          }
          cursor = { k: 's', s: decoded.s, c: new Date(decoded.c), i: decoded.i };
        } else if (decoded.k !== 't') {
          return c.json({ error: 'Invalid cursor' }, 400);
        } else {
          cursor = { k: 't', c: new Date(decoded.c), i: decoded.i };
        }
      }
      const hashtagQuery = c.req.query('hashtag');
      if (hashtagQuery !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_]{0,63}$/.test(hashtagQuery)) {
        return c.json({ error: 'Invalid hashtag' }, 400);
      }
      const countryQuery = c.req.query('country');
      if (countryQuery !== undefined && !/^[A-Z]{2}$/.test(countryQuery)) {
        return c.json({ error: 'Invalid country' }, 400);
      }
      try {
        const staffAccountIds =
          mode === 'active'
            ? new Set(await deps.authStore.listStaffAccountIds())
            : new Set<string>();
        const rows = await deps.store.listFeed({
          limit,
          mode,
          cursor,
          staffAccountIds,
          ...(hashtagQuery === undefined ? {} : { hashtag: hashtagQuery }),
          ...(countryQuery === undefined ? {} : { country: countryQuery }),
        });
        const maybeKept = await Promise.all(
          rows.map(async (row) => {
            const kept = await dropMissingVideoRow(deps.store, row);
            return kept === null ? null : { ...kept, replyCount: row.replyCount };
          }),
        );
        const kept = maybeKept.filter((row): row is NonNullable<typeof row> => row !== null);
        const authors = await Promise.all(
          kept.map((row) =>
            row.accountId === null
              ? Promise.resolve(undefined)
              : deps.authStore.getAccount(row.accountId),
          ),
        );
        const messages = await attachHeartStats(
          (ids, viewer) => deps.store.heartStats(ids, viewer),
          account.id,
          kept.map((row, i) => {
            const author = authors[i];
            const pay = messagePay(row, author, deps.lnurlServer);
            const role = row.accountId === null ? undefined : (author?.role ?? 'basis');
            return serializeMessage(row, pay, role, row.replyCount, true, undefined);
          }),
        );
        let nextCursor: string | undefined;
        if (rows.length === limit) {
          const last = rows[rows.length - 1];
          if (last !== undefined) {
            nextCursor =
              mode === 'popular'
                ? encodeMessageFeedCursor({
                    k: 's',
                    s: last.sats,
                    c: last.createdAt.toISOString(),
                    i: last.id,
                  })
                : encodeMessageFeedCursor({
                    k: 't',
                    c: last.createdAt.toISOString(),
                    i: last.id,
                  });
          }
        }
        return c.json(nextCursor === undefined ? { messages } : { messages, nextCursor }, 200);
      } catch {
        logEvent('messages.list.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .post('/', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const gate = requireAction(account, 'forum.post');
      if (!gate.ok) {
        return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: gate.missing }, 409);
      }
      /* v8 ignore next -- requireAction already rejected a missing name */
      const authorName = (account.name ?? '').trim();
      /* v8 ignore next -- missing content-type is JSON parse 400 */
      const requestType = c.req.header('content-type') ?? '';
      if (requestType.toLowerCase().includes('multipart/form-data')) {
        return postMultipartMessage(deps, limiters, c, account, authorName);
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
      const parsed = postBody.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: 'Expected a JSON body with text and/or photo' }, 400);
      }
      const parsedPlace = normalizePlace(parsed.data.place);
      if (!parsedPlace.ok) {
        return c.json({ error: parsedPlace.error }, 400);
      }
      if (parsedPlace.value !== null && parsed.data.inReplyTo !== undefined) {
        return c.json({ error: 'A reply cannot include a place' }, 400);
      }
      const place = parsedPlace.value;
      const rawText = parsed.data.text ?? '';
      const text = normalizeForumText(rawText);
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
        photo = decodedGallery[0];
        extraPhotos = decodedGallery.slice(1);
      } else if (parsed.data.photo !== undefined) {
        const decoded = decodeForumPhoto(parsed.data.photo.contentType, parsed.data.photo.data);
        if (decoded === null) {
          return c.json({ error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
        }
        decoded.takenAt = normalizePhotoTakenAt(parsed.data.photo.takenAt);
        photo = decoded;
      }
      if (text === '' && photo === undefined) {
        return c.json(
          { error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters or include a photo` },
          400,
        );
      }
      const repayableParsed = parseGoalRepayable(parsed.data.goalRepayable, 'json');
      if (!repayableParsed.ok) {
        return c.json({ error: ASK_OBLIGATION_TRUE }, 400);
      }
      const termParsed = parseGoalTermDays(parsed.data.goalTermDays, 'json');
      if (!termParsed.ok) {
        return c.json({ error: ASK_TERM_RANGE }, 400);
      }
      if (
        parsed.data.inReplyTo !== undefined &&
        (typeof parsed.data.goalSats === 'number' ||
          goalFieldPresent(parsed.data.goalCurrency) ||
          goalFieldPresent(parsed.data.goalAmount) ||
          repayableParsed.value === true ||
          termParsed.value !== null)
      ) {
        return c.json({ error: 'A reply cannot ask for a goal' }, 400);
      }
      let parentId: string | null = null;
      let ownParent = false;
      if (parsed.data.inReplyTo !== undefined) {
        if (!MESSAGE_ID_RE.test(parsed.data.inReplyTo)) {
          return c.json({ error: 'Not found' }, 404);
        }
        const parent = await deps.store.getById(parsed.data.inReplyTo);
        // One-level only: replies to replies are not parents. Soft-hidden parents are missing.
        if (parent === undefined || parent.parentId !== null || parent.deletedAt !== null) {
          return c.json({ error: 'Not found' }, 404);
        }
        parentId = parent.id;
        ownParent = parent.accountId === account.id;
      }
      const shaped = readGoalPair(
        parsed.data.goalSats ?? null,
        parsed.data.goalCurrency,
        parsed.data.goalAmount,
      );
      if (!shaped.ok) {
        return c.json({ error: shaped.error }, 400);
      }
      const frozen = await frozenAskResponse(
        deps,
        c,
        shaped.legacy,
        shaped.currency,
        shaped.amount,
      );
      if (frozen instanceof Response) {
        return frozen;
      }
      const obligated = withGoalRepayable(frozen.goal, repayableParsed.value);
      if (!obligated.ok) {
        return c.json({ error: obligated.error }, 400);
      }
      const termed = withGoalTermDays(obligated.goal, termParsed.value);
      if (!termed.ok) {
        return c.json({ error: termed.error }, 400);
      }
      const shopParsed = await postedShopAccount(deps, text, parentId, parsed.data.shopUsername);
      if (!shopParsed.ok) {
        return c.json({ error: shopParsed.error }, shopParsed.status);
      }
      const shopProblem = shopPinRegistrationProblem(text, parentId, place);
      if (shopProblem !== null) {
        return c.json({ error: shopProblem }, 400);
      }
      const shopAccountMissing = shopAccountRequiredProblem(text, parentId, shopParsed.snapshot);
      if (shopAccountMissing !== null) {
        return c.json({ error: shopAccountMissing }, 400);
      }
      return persistForumPost(
        deps,
        limiters,
        c,
        account,
        authorName,
        text,
        parentId,
        photo,
        undefined,
        extraPhotos.length > 0 ? extraPhotos : undefined,
        termed.goal,
        place,
        shopParsed.snapshot,
        ownParent,
      );
    })
    .get('/compose-target', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const gate = requireAction(account, 'forum.post');
      if (!gate.ok) {
        return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: gate.missing }, 409);
      }
      try {
        const accounts = await deps.authStore.listAccounts();
        const platform = accounts.find((row) => row.isPlatform === true);
        if (platform === undefined) {
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        const live = await ensureProfileMessage({
          auth: deps.authStore,
          messages: deps.store,
          account: platform,
          now: deps.now,
        });
        const messageId = live.profileMessageId;
        if (typeof messageId !== 'string' || messageId.trim() === '') {
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        const row = await deps.store.getById(messageId);
        if (row === undefined) {
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        /* v8 ignore next 3 -- ensureProfileMessage returns a live id; deletedAt is a hide race */
        if (row.deletedAt !== null) {
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        if (receivingAddress(live, deps.lnurlServer) === null) {
          return c.json({ error: 'This message cannot be paid yet', code: CANNOT_RECEIVE }, 400);
        }
        if (!messagePay(row, live, deps.lnurlServer).payable) {
          return c.json({ error: 'This message cannot be paid yet' }, 400);
        }
        const firstPostFree = !(await deps.store.accountHasTopLevelPost(
          account.id,
          account.profileMessageId ?? null,
        ));
        return c.json({ messageId: row.id, sats: row.sats, firstPostFree }, 200);
      } catch {
        logEvent('messages.compose_target.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id/photo/:file', (c) => {
      const match = /^([1-9])\.(jpg|jpeg|png|webp)$/.exec(c.req.param('file'));
      if (match === null) {
        return c.json({ error: 'Photo not found' }, 404);
      }
      return serveForumPhoto(deps, c, c.req.param('id'), Number(match[1]));
    })
    .get('/:id/photo.jpg', (c) => serveForumPhoto(deps, c, c.req.param('id')))
    .get('/:id/photo.jpeg', (c) => serveForumPhoto(deps, c, c.req.param('id')))
    .get('/:id/photo.png', (c) => serveForumPhoto(deps, c, c.req.param('id')))
    .get('/:id/photo.webp', (c) => serveForumPhoto(deps, c, c.req.param('id')))
    .get('/:id/photo', (c) => serveForumPhoto(deps, c, c.req.param('id')))
    .get('/:id/video.mp4', (c) => serveForumVideo(deps, c, c.req.param('id'), 'mp4'))
    .get('/:id/video.webm', (c) => serveForumVideo(deps, c, c.req.param('id'), 'webm'))
    .get('/:id/video.mov', (c) => serveForumVideo(deps, c, c.req.param('id'), 'mov'))
    .get('/:id/replies', async (c) => {
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const account = await authedAccount(deps, c.req.header('authorization'));
      try {
        const parent = await deps.store.getById(id);
        if (parent === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const isStaff = account !== null && roleAtLeast(account.role, 'moderator');
        if (parent.deletedAt !== null && !isStaff) {
          return c.json({ error: 'Not found' }, 404);
        }
        const rows = await deps.store.listReplies(id, MESSAGE_LIST_LIMIT, isStaff);
        const heartSenders = await deps.store.heartSenders(id);
        const heartAccountIds = [...new Set(heartSenders.map((heart) => heart.accountId))];
        const heartAccounts = new Map(
          (await deps.authStore.getAccounts(heartAccountIds)).map((heartAccount) => [
            heartAccount.id,
            heartAccount,
          ]),
        );
        const messages = [];
        for (const row of rows) {
          if (row.deletedAt !== null) {
            try {
              const author =
                row.accountId === null ? undefined : await deps.authStore.getAccount(row.accountId);
              const role = row.accountId === null ? undefined : (author?.role ?? 'basis');
              const deletedBy = await resolveDeletedBy(deps.authStore, row);
              messages.push(
                serializeMessage(row, NOT_PAYABLE, role, undefined, true, {
                  deletedAt: row.deletedAt,
                  deletedBy,
                }),
              );
            } catch {
              // One child must not 503 the thread (invalid createdAt, author lookup).
              continue;
            }
            continue;
          }
          const kept = await dropMissingVideoRow(deps.store, row);
          if (kept === null) {
            continue;
          }
          try {
            const author =
              row.accountId === null ? undefined : await deps.authStore.getAccount(row.accountId);
            const role = row.accountId === null ? undefined : (author?.role ?? 'basis');
            const pay =
              row.accountId === null ? NOT_PAYABLE : messagePay(kept, author, deps.lnurlServer);
            messages.push(serializeMessage(kept, pay, role, undefined, true, undefined));
          } catch {
            // One child must not 503 the thread (invalid createdAt, author lookup).
            continue;
          }
        }
        return c.json(
          {
            messages: await attachHeartStats(
              (ids, viewer) => deps.store.heartStats(ids, viewer),
              account === null ? null : account.id,
              messages,
            ),
            hearts: heartSenders.map((heart) => {
              const heartAccount = heartAccounts.get(heart.accountId);
              return {
                accountId: heart.accountId,
                name: heartAccount?.name ?? '',
                ...(heartAccount?.username === undefined || heartAccount.username === null
                  ? {}
                  : { username: heartAccount.username }),
                ...(heartAccount === undefined ? {} : { role: heartAccount.role }),
                sats: heart.sats,
                amountUsd: heart.amountUsd,
                amountChf: heart.amountChf,
                amountEur: heart.amountEur,
                amountPhp: heart.amountPhp,
                createdAt: heart.createdAt.toISOString(),
              };
            }),
          },
          200,
        );
      } catch {
        logEvent('messages.replies.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id/external-profile', async (c) => {
      const result = await publicExternalAuthorProfile(deps, c.req.param('id'));
      if (result.status === 200) {
        return c.json(result.body, 200);
      }
      if (result.status === 503) {
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      return c.json({ error: 'Not found' }, 404);
    })
    .get('/:id/external-posts', async (c) => {
      const result = await publicExternalAuthorPosts(deps, c.req.param('id'));
      if (result.status === 404) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (result.status === 503) {
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      try {
        const viewer = await authedAccount(deps, c.req.header('authorization'));
        const messages = [];
        for (const row of result.messages) {
          const kept = await dropMissingVideoRow(deps.store, row);
          if (kept === null) {
            continue;
          }
          try {
            messages.push(serializeMessage(kept, NOT_PAYABLE, undefined, row.replyCount, true));
          } catch {
            continue;
          }
        }
        return c.json(
          {
            messages: await attachHeartStats(
              (ids, viewerId) => deps.store.heartStats(ids, viewerId),
              viewer === null ? null : viewer.id,
              messages,
            ),
          },
          200,
        );
      } catch {
        logEvent('messages.external_posts.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id/external-shops', async (c) => {
      const result = await publicExternalAuthorShops(deps, c.req.param('id'));
      if (result.status === 404) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (result.status === 503) {
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      try {
        const viewer = await authedAccount(deps, c.req.header('authorization'));
        const messages = [];
        for (const row of result.messages) {
          const kept = await dropMissingVideoRow(deps.store, row);
          if (kept === null) {
            continue;
          }
          try {
            messages.push(serializeMessage(kept, NOT_PAYABLE, undefined, row.replyCount, true));
          } catch {
            continue;
          }
        }
        return c.json(
          {
            messages: await attachHeartStats(
              (ids, viewerId) => deps.store.heartStats(ids, viewerId),
              viewer === null ? null : viewer.id,
              messages,
            ),
          },
          200,
        );
      } catch {
        logEvent('messages.external_shops.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id/external-credits', async (c) => {
      const result = await publicExternalAuthorCredits(deps, c.req.param('id'));
      if (result.status === 404) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (result.status === 503) {
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      try {
        const viewer = await authedAccount(deps, c.req.header('authorization'));
        const messages = [];
        for (const row of result.messages) {
          const kept = await dropMissingVideoRow(deps.store, row);
          if (kept === null) {
            continue;
          }
          try {
            messages.push(serializeMessage(kept, NOT_PAYABLE, undefined, row.replyCount, true));
          } catch {
            continue;
          }
        }
        return c.json(
          {
            messages: await attachHeartStats(
              (ids, viewerId) => deps.store.heartStats(ids, viewerId),
              viewer === null ? null : viewer.id,
              messages,
            ),
          },
          200,
        );
      } catch {
        logEvent('messages.external_credits.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id/external-replies', async (c) => {
      const result = await publicExternalAuthorReplies(deps, c.req.param('id'));
      if (result.status === 404) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (result.status === 503) {
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      try {
        const viewer = await authedAccount(deps, c.req.header('authorization'));
        const messages = [];
        for (const row of result.messages) {
          const kept = await dropMissingVideoRow(deps.store, row);
          if (kept === null) {
            continue;
          }
          try {
            messages.push(serializeMessage(kept, NOT_PAYABLE, undefined, undefined, true));
          } catch {
            continue;
          }
        }
        return c.json(
          {
            messages: await attachHeartStats(
              (ids, viewerId) => deps.store.heartStats(ids, viewerId),
              viewer === null ? null : viewer.id,
              messages,
            ),
          },
          200,
        );
      } catch {
        logEvent('messages.external_replies.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .delete('/:id', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      if (!roleAtLeast(account.role, 'moderator')) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      try {
        const target = await deps.store.getById(id);
        if (target === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const liveCredit = target.deletedAt === null && target.goalRepayable === true;
        if (liveCredit && (await creditStillOpen(deps.store, target))) {
          logEvent('messages.delete.open_credit', { messageId: id, accountId: account.id });
          return c.json({ error: 'An open credit cannot be deleted' }, 409);
        }
        const at = new Date(deps.now());
        const tagged = await deps.store.markDeleted(
          id,
          at,
          account.id,
          liveCredit ? target.sats : undefined,
        );
        if (!tagged) {
          const now = liveCredit ? await deps.store.getById(id) : undefined;
          if (now === undefined) {
            return c.json({ error: 'Not found' }, 404);
          }
          if (now.deletedAt === null) {
            logEvent('messages.delete.open_credit', { messageId: id, accountId: account.id });
            return c.json({ error: 'An open credit cannot be deleted' }, 409);
          }
        }
        if (target.accountId === null && target.authorPubkey !== null) {
          const cascaded = await deps.store.blockPubkeyAndHideRows(
            target.authorPubkey,
            at,
            account.id,
            id,
          );
          logEvent('messages.external.blocked', { messageId: id, hidden: cascaded + 1 });
        }
        if (deps.nostrPublisher && deps.nostrKek) {
          try {
            await retractHiddenForumNotes(
              {
                store: deps.store,
                authStore: deps.authStore,
                retiredKeys: deps.nostrRetiredKeys,
                publisher: deps.nostrPublisher,
                kek: deps.nostrKek,
                now: deps.now,
                env: deps.env ?? {},
                fetchImpl,
              },
              id,
            );
          } catch {
            logEvent('messages.delete.retract_failed', { messageId: id });
          }
        }
        logEvent('messages.deleted', {
          messageId: id,
          accountId: account.id,
          role: account.role,
        });
        try {
          const childIds = await deps.store.listChildIds(id);
          if (deps.notificationStore !== undefined) {
            await deps.notificationStore.deleteByMessageIds([id, ...childIds]);
          }
        } catch {
          logEvent('messages.delete.notifications_failed', { messageId: id });
        }
        return c.body(null, 204);
      } catch {
        logEvent('messages.delete.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .patch('/:id/place', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      if (!roleAtLeast(account.role, 'moderator')) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const raw: unknown = await c.req.json().catch(() => null);
      if (
        raw === null ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        !Object.prototype.hasOwnProperty.call(raw, 'place')
      ) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      const parsed = normalizePlace((raw as { place: unknown }).place);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, 400);
      }
      try {
        const row = await deps.store.getById(id);
        if (row === undefined || row.deletedAt !== null) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (row.parentId !== null) {
          return c.json({ error: 'A reply cannot include a place' }, 400);
        }
        if (!textHasHashtagToken(row.text, '21GiftsShop')) {
          return c.json({ error: 'Only a shop note can set a place' }, 400);
        }
        if (parsed.value === null) {
          return c.json({ error: SHOP_NAME_REQUIRED }, 400);
        }
        const problem = shopPlaceProblem(parsed.value);
        if (problem !== null) {
          return c.json({ error: problem }, 400);
        }
        const placeChanged = !placesMatch(row.place ?? null, parsed.value);
        const written = placeChanged
          ? await deps.store.setPlace(id, parsed.value, {
              id: crypto.randomUUID(),
              messageId: id,
              actorId: account.id,
              createdAt: new Date(deps.now()),
              field: 'place',
              before: row.place ?? null,
              after: parsed.value,
            })
          : await deps.store.setPlace(id, parsed.value);
        if (typeof written === 'string') {
          return c.json({ error: written }, 400);
        }
        if (!written) {
          return c.json({ error: 'Not found' }, 404);
        }
        const updated = await deps.store.getById(id);
        if (updated === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const author =
          updated.accountId === null
            ? undefined
            : await deps.authStore.getAccount(updated.accountId);
        const pay =
          updated.accountId === null ? NOT_PAYABLE : messagePay(updated, author, deps.lnurlServer);
        const role = updated.accountId === null ? undefined : (author?.role ?? 'basis');
        logEvent('messages.place.updated', {
          messageId: id,
          accountId: account.id,
          role: account.role,
        });
        const npub = await ensureShopIdentity(deps, updated.id);
        if (npub !== undefined) updated.shopNpub = npub;
        const attached = await attachHeartStats(
          (ids, viewer) => deps.store.heartStats(ids, viewer),
          account.id,
          [
            serializeMessage(
              updated,
              pay,
              role,
              await deps.store.countAttributedReplies(updated.id),
              undefined,
              undefined,
            ),
          ],
        );
        const body = attached[0];
        /* v8 ignore next 3 -- attachHeartStats returns one object per input */
        if (body === undefined) {
          throw new Error('attachHeartStats returned no message');
        }
        return c.json(body, 200);
      } catch {
        logEvent('messages.place.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .patch('/:id/shop-account', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      if (!roleAtLeast(account.role, 'moderator')) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const raw: unknown = await c.req.json().catch(() => null);
      if (
        raw === null ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        !Object.prototype.hasOwnProperty.call(raw, 'username')
      ) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      const usernameValue = (raw as { username: unknown }).username;
      let normalizedUsername: string | undefined;
      if (usernameValue === null) {
        normalizedUsername = undefined;
      } else if (typeof usernameValue !== 'string') {
        return c.json({ error: 'Username is not valid' }, 400);
      } else {
        const normalized = normalizeUsername(usernameValue.trim().replace(/^@/, ''));
        if (normalized === null) {
          return c.json({ error: 'Username is not valid' }, 400);
        }
        normalizedUsername = normalized;
      }
      try {
        const row = await deps.store.getById(id);
        if (row === undefined || row.deletedAt !== null) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (row.parentId !== null) {
          return c.json({ error: 'A reply cannot include a shop account' }, 400);
        }
        if (!textHasHashtagToken(row.text, '21GiftsShop')) {
          return c.json({ error: 'Only a shop note can set a shop account' }, 400);
        }
        if (normalizedUsername === undefined) {
          return c.json({ error: SHOP_ACCOUNT_REQUIRED }, 400);
        }
        const found = await deps.authStore.getAccountByUsername(normalizedUsername);
        if (found === undefined) {
          return c.json({ error: 'No account with that username' }, 404);
        }
        const storedUsername = found.username;
        if (typeof storedUsername !== 'string' || storedUsername.trim() === '') {
          return c.json({ error: 'No account with that username' }, 404);
        }
        const snapshot = {
          id: found.id,
          username: storedUsername,
          name: found.name ?? '',
        };
        const accountChanged = !shopAccountsMatch(row.shopAccount, snapshot);
        const written = accountChanged
          ? await deps.store.setShopAccount(id, snapshot, {
              id: crypto.randomUUID(),
              messageId: id,
              actorId: account.id,
              createdAt: new Date(deps.now()),
              field: 'shop_account',
              before: row.shopAccount ?? null,
              after: snapshot,
            })
          : await deps.store.setShopAccount(id, snapshot);
        if (!written) {
          return c.json({ error: 'Not found' }, 404);
        }
        const updated = await deps.store.getById(id);
        if (updated === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const author =
          updated.accountId === null
            ? undefined
            : await deps.authStore.getAccount(updated.accountId);
        const pay =
          updated.accountId === null ? NOT_PAYABLE : messagePay(updated, author, deps.lnurlServer);
        const role = updated.accountId === null ? undefined : (author?.role ?? 'basis');
        logEvent('messages.shop_account.updated', {
          messageId: id,
          accountId: account.id,
          role: account.role,
        });
        const npub = await ensureShopIdentity(deps, updated.id);
        if (npub !== undefined) updated.shopNpub = npub;
        const attached = await attachHeartStats(
          (ids, viewer) => deps.store.heartStats(ids, viewer),
          account.id,
          [
            serializeMessage(
              updated,
              pay,
              role,
              await deps.store.countAttributedReplies(updated.id),
              undefined,
              undefined,
            ),
          ],
        );
        const body = attached[0];
        /* v8 ignore next 3 -- attachHeartStats returns one object per input */
        if (body === undefined) {
          throw new Error('attachHeartStats returned no message');
        }
        return c.json(body, 200);
      } catch {
        logEvent('messages.shop_account.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .patch('/:id/text', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      if (!roleAtLeast(account.role, 'moderator')) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const raw: unknown = await c.req.json().catch(() => null);
      if (
        raw === null ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        !Object.prototype.hasOwnProperty.call(raw, 'text') ||
        typeof (raw as { text: unknown }).text !== 'string'
      ) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      const normalized = normalizeForumText((raw as { text: string }).text);
      if (normalized === null) {
        return c.json({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` }, 400);
      }
      try {
        const row = await deps.store.getById(id);
        if (row === undefined || row.deletedAt !== null) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (row.parentId !== null) {
          return c.json({ error: 'A reply cannot be edited' }, 400);
        }
        if (!textHasHashtagToken(row.text, '21GiftsShop')) {
          return c.json({ error: 'Only a shop note can be edited' }, 400);
        }
        if (normalized === '' && !row.hasPhoto && row.hasVideo !== true) {
          return c.json(
            { error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters or include a photo` },
            400,
          );
        }
        const ensured = ensureShopNoteTag(normalized);
        if (ensured.length > MESSAGE_MAX_LENGTH) {
          return c.json({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` }, 400);
        }
        const pinned = row.place ?? null;
        if (pinned !== null && shopPlaceProblem(pinned) === null) {
          const textProblem = shopTextProblem(ensured, pinned);
          if (textProblem !== null) {
            return c.json({ error: textProblem }, 400);
          }
        }
        if (ensured === row.text) {
          const author =
            row.accountId === null ? undefined : await deps.authStore.getAccount(row.accountId);
          const pay =
            row.accountId === null ? NOT_PAYABLE : messagePay(row, author, deps.lnurlServer);
          const role = row.accountId === null ? undefined : (author?.role ?? 'basis');
          const attached = await attachHeartStats(
            (ids, viewer) => deps.store.heartStats(ids, viewer),
            account.id,
            [
              serializeMessage(
                row,
                pay,
                role,
                await deps.store.countAttributedReplies(row.id),
                undefined,
                undefined,
              ),
            ],
          );
          const body = attached[0];
          /* v8 ignore next 3 -- attachHeartStats returns one object per input */
          if (body === undefined) {
            throw new Error('attachHeartStats returned no message');
          }
          return c.json(body, 200);
        }
        const written = await deps.store.updateText(id, ensured, {
          id: crypto.randomUUID(),
          messageId: id,
          actorId: account.id,
          createdAt: new Date(deps.now()),
          field: 'text',
          before: row.text,
          after: ensured,
        });
        if (typeof written === 'string') {
          return c.json({ error: written }, 400);
        }
        if (written === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const updated = await deps.store.getById(id);
        if (updated === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const author =
          updated.accountId === null
            ? undefined
            : await deps.authStore.getAccount(updated.accountId);
        const pay =
          updated.accountId === null ? NOT_PAYABLE : messagePay(updated, author, deps.lnurlServer);
        const role = updated.accountId === null ? undefined : (author?.role ?? 'basis');
        logEvent('messages.text.updated', {
          messageId: id,
          accountId: account.id,
          role: account.role,
        });
        const npub = await ensureShopIdentity(deps, updated.id);
        if (npub !== undefined) updated.shopNpub = npub;
        const attached = await attachHeartStats(
          (ids, viewer) => deps.store.heartStats(ids, viewer),
          account.id,
          [
            serializeMessage(
              updated,
              pay,
              role,
              await deps.store.countAttributedReplies(updated.id),
              undefined,
              undefined,
            ),
          ],
        );
        const body = attached[0];
        /* v8 ignore next 3 -- attachHeartStats returns one object per input */
        if (body === undefined) {
          throw new Error('attachHeartStats returned no message');
        }
        return c.json(body, 200);
      } catch {
        logEvent('messages.text.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .patch('/:id/photos', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      if (!roleAtLeast(account.role, 'moderator')) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const raw: unknown = await c.req.json().catch(() => null);
      if (
        raw === null ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        !Object.prototype.hasOwnProperty.call(raw, 'photos') ||
        !Array.isArray((raw as { photos: unknown }).photos)
      ) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      const listed = (raw as { photos: unknown[] }).photos;
      if (listed.length > 10) {
        return c.json({ error: 'At most 10 photos' }, 400);
      }
      const decoded: ForumPhoto[] = [];
      for (const item of listed) {
        if (
          item === null ||
          typeof item !== 'object' ||
          Array.isArray(item) ||
          typeof (item as { contentType?: unknown }).contentType !== 'string' ||
          typeof (item as { data?: unknown }).data !== 'string'
        ) {
          return c.json({ error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
        }
        const photo = item as { contentType: string; data: string; takenAt?: unknown };
        const next = decodeForumPhoto(photo.contentType, photo.data);
        if (next === null) {
          return c.json({ error: 'Photo must be a JPEG, PNG, or WebP under 1 MiB' }, 400);
        }
        next.takenAt = normalizePhotoTakenAt(photo.takenAt);
        decoded.push(next);
      }
      try {
        const row = await deps.store.getById(id);
        if (row === undefined || row.deletedAt !== null) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (row.parentId !== null) {
          return c.json({ error: 'A reply cannot be edited' }, 400);
        }
        if (!textHasHashtagToken(row.text, '21GiftsShop')) {
          return c.json({ error: 'Only a shop note can be edited' }, 400);
        }
        const written = await deps.store.replacePhotos(id, decoded);
        if (written === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        const author =
          written.accountId === null
            ? undefined
            : await deps.authStore.getAccount(written.accountId);
        const pay =
          written.accountId === null ? NOT_PAYABLE : messagePay(written, author, deps.lnurlServer);
        const role = written.accountId === null ? undefined : (author?.role ?? 'basis');
        logEvent('messages.photos.updated', {
          messageId: id,
          accountId: account.id,
          role: account.role,
        });
        const attached = await attachHeartStats(
          (ids, viewer) => deps.store.heartStats(ids, viewer),
          account.id,
          [
            serializeMessage(
              written,
              pay,
              role,
              await deps.store.countAttributedReplies(written.id),
              undefined,
              undefined,
            ),
          ],
        );
        const body = attached[0];
        /* v8 ignore next 3 -- attachHeartStats returns one object per input */
        if (body === undefined) {
          throw new Error('attachHeartStats returned no message');
        }
        return c.json(body, 200);
      } catch {
        logEvent('messages.photos.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id/edits', async (c) => {
      const header = c.req.header('authorization');
      if ((await checkOperator('read', deps, header)) !== true) {
        const account = await authedAccount(deps, header);
        if (account === null) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        if (!roleAtLeast(account.role, 'moderator')) {
          return c.json({ error: 'Forbidden' }, 403);
        }
      }
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      try {
        const row = await deps.store.getById(id);
        if (
          row === undefined ||
          row.parentId !== null ||
          !textHasHashtagToken(row.text, '21GiftsShop')
        ) {
          return c.json({ error: 'Not found' }, 404);
        }
        const rows = await deps.store.listEdits(id);
        const edits = [];
        for (const item of rows) {
          const actor = await deps.authStore.getAccount(item.actorId);
          edits.push({
            id: item.id,
            createdAt: item.createdAt.toISOString(),
            field: publicEditField(item.field),
            before: item.before,
            after: item.after,
            actor:
              actor === undefined
                ? { id: item.actorId, name: null, role: null }
                : { id: actor.id, name: actor.name, role: actor.role },
          });
        }
        logEvent('messages.edits.listed', { messageId: id, count: edits.length });
        return c.json({ edits }, 200);
      } catch {
        logEvent('messages.edits.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/stats', async (c) => {
      try {
        const rows = await deps.store.postCountsByUtcDay();
        return c.json(buildPostStats(rows, deps.now()), 200);
      } catch {
        logEvent('posts.stats.failed');
        return c.json({ error: 'Post stats are unavailable' }, 503);
      }
    })
    .get('/hidden', async (c) => {
      const header = c.req.header('authorization');
      if ((await checkOperator('read', deps, header)) !== true) {
        const account = await authedAccount(deps, header);
        if (account === null) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        if (!roleAtLeast(account.role, 'moderator')) {
          return c.json({ error: 'Forbidden' }, 403);
        }
      }
      try {
        const rows = await deps.store.listHidden(MESSAGE_LIST_LIMIT);
        const messages = [];
        for (const row of rows) {
          messages.push(serializeHiddenMessage(row, await resolveDeletedBy(deps.authStore, row)));
        }
        logEvent('messages.hidden.listed', { count: messages.length });
        return c.json({ messages }, 200);
      } catch {
        logEvent('messages.hidden.list_failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/places', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const gate = requireAction(account, 'forum.read');
      if (!gate.ok) {
        return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: gate.missing }, 409);
      }
      const limitQuery = c.req.query('limit');
      let limit: number;
      if (limitQuery === undefined) {
        limit = MAP_PIN_LIMIT;
      } else if (/^\d+$/.test(limitQuery)) {
        const n = Number(limitQuery);
        if (n < 1 || n > MAP_PIN_LIMIT) {
          return c.json({ error: 'Invalid limit' }, 400);
        }
        limit = n;
      } else {
        return c.json({ error: 'Invalid limit' }, 400);
      }
      try {
        const rows = await deps.store.listPlaces(limit);
        return c.json(
          {
            places: rows.map((row) => ({
              id: row.id,
              name: row.name,
              createdAt: row.createdAt.toISOString(),
              lat: row.lat,
              lng: row.lng,
              label: row.label,
              address: row.address,
              shop: row.shop,
              countryCode: placeCountryCode(row),
              shopNpub: row.shopNpub,
              ...(row.accountId === null ? {} : { accountId: row.accountId }),
            })),
          },
          200,
        );
      } catch {
        logEvent('messages.places.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/shops/public', async (c) => {
      try {
        const rows = await deps.store.listShopPins(MAP_PIN_LIMIT);
        const apiBase = resolvePublicApiBase(deps.env ?? {});
        const shops = [];
        for (const row of rows) {
          const shop = publicShopPin(apiBase, row);
          if (shop !== null) shops.push(shop);
        }
        return c.json({ shops }, 200, PUBLIC_SHOPS_CACHE);
      } catch {
        logEvent('messages.shops_public.failed');
        return c.json({ error: 'Messages are unavailable' }, 503, { 'Cache-Control': 'no-store' });
      }
    })
    .post('/:id/translate', async (c) => {
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const parsed = translateBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      const target: TranslateTarget = parsed.data.target;
      try {
        let row = await deps.store.getById(id);
        if (row === undefined) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (row.deletedAt !== null) {
          const account = await authedAccount(deps, c.req.header('authorization'));
          if (account === null || !roleAtLeast(account.role, 'moderator')) {
            return c.json({ error: 'Not found' }, 404);
          }
        } else if (await withheldFromPublic(deps, row)) {
          return c.json({ error: 'Not found' }, 404);
        } else {
          const kept = await dropMissingVideoRow(deps.store, row);
          if (kept === null) {
            return c.json({ error: 'Not found' }, 404);
          }
          row = kept;
        }
        if (row.text.trim() === '') {
          return c.json({ error: 'Invalid body' }, 400);
        }
        const result = await translateForumNote(
          translationStore,
          deps.env ?? {},
          id,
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
        logEvent('messages.translate.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id', async (c) => {
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const sinceSatsRaw = c.req.query('sinceSats');
      let sinceSats: number | undefined;
      if (sinceSatsRaw !== undefined) {
        if (!/^\d+$/.test(sinceSatsRaw)) {
          return c.json({ error: 'Expected sinceSats to be a non-negative integer' }, 400);
        }
        sinceSats = Number(sinceSatsRaw);
      }
      const sinceReceivedSatsRaw = c.req.query('sinceReceivedSats');
      let sinceReceivedSats: number | undefined;
      if (sinceReceivedSatsRaw !== undefined) {
        if (!/^\d+$/.test(sinceReceivedSatsRaw)) {
          return c.json({ error: 'Expected sinceReceivedSats to be a non-negative integer' }, 400);
        }
        sinceReceivedSats = Number(sinceReceivedSatsRaw);
      }
      const started = deps.now();
      const timeoutMs = deps.waitSatsTimeoutMs ?? WAIT_SATS_TIMEOUT_MS;
      const pollMs = deps.waitSatsPollMs ?? WAIT_SATS_POLL_MS;
      const sleep = deps.waitSatsSleep ?? defaultWaitSatsSleep;
      try {
        for (;;) {
          const row = await deps.store.getById(id);
          if (row === undefined) {
            return c.json({ error: 'Not found' }, 404);
          }
          if (row.deletedAt !== null) {
            const account = await authedAccount(deps, c.req.header('authorization'));
            if (account === null || !roleAtLeast(account.role, 'moderator')) {
              return c.json({ error: 'Not found' }, 404);
            }
            const author =
              row.accountId === null ? undefined : await deps.authStore.getAccount(row.accountId);
            const role = row.accountId === null ? undefined : (author?.role ?? 'basis');
            const deletedBy = await resolveDeletedBy(deps.authStore, row);
            const attached = await attachHeartStats(
              (ids, viewer) => deps.store.heartStats(ids, viewer),
              account.id,
              [
                serializeMessage(
                  row,
                  NOT_PAYABLE,
                  role,
                  row.parentId === null
                    ? await deps.store.countAttributedReplies(row.id)
                    : undefined,
                  true,
                  {
                    deletedAt: row.deletedAt,
                    deletedBy,
                  },
                ),
              ],
            );
            const body = attached[0];
            /* v8 ignore next 3 -- attachHeartStats returns one object per input */
            if (body === undefined) {
              throw new Error('attachHeartStats returned no message');
            }
            return c.json(body, 200);
          }
          if (await withheldFromPublic(deps, row)) {
            return c.json({ error: 'Not found' }, 404);
          }
          if (
            ((sinceSats !== undefined && row.sats <= sinceSats) ||
              (row.parentId !== null &&
                sinceReceivedSats !== undefined &&
                (row.receivedSats ?? 0) <= sinceReceivedSats)) &&
            deps.now() - started < timeoutMs
          ) {
            await sleep(pollMs);
            continue;
          }
          const author =
            row.accountId === null ? undefined : await deps.authStore.getAccount(row.accountId);
          const pay =
            row.accountId === null ? NOT_PAYABLE : messagePay(row, author, deps.lnurlServer);
          const role = row.accountId === null ? undefined : (author?.role ?? 'basis');
          const kept = await dropMissingVideoRow(deps.store, row);
          if (kept === null) {
            return c.json({ error: 'Not found' }, 404);
          }
          const viewer = await authedAccount(deps, c.req.header('authorization'));
          const attached = await attachHeartStats(
            (ids, viewerId) => deps.store.heartStats(ids, viewerId),
            viewer === null ? null : viewer.id,
            [
              serializeMessage(
                kept,
                pay,
                role,
                kept.parentId === null
                  ? await deps.store.countAttributedReplies(kept.id)
                  : undefined,
                true,
                undefined,
              ),
            ],
          );
          const body = attached[0];
          /* v8 ignore next 3 -- attachHeartStats returns one object per input */
          if (body === undefined) {
            throw new Error('attachHeartStats returned no message');
          }
          return c.json(body, 200);
        }
      } catch {
        logEvent('messages.get.failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/:id/repayment', (c) => repaymentStatus(deps, c))
    .post('/:id/repayment', (c) => repaymentInvoice(deps, c))
    .post('/:id/repayment/due', (c) => repaymentDueBills(deps, c))
    .post('/:id/repayment/close', (c) => repaymentClose(deps, c))
    .post('/:id/invoice', async (c) => {
      const account = await authedAccount(deps, c.req.header('authorization'));
      if (account === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const payGate = requireAction(account, 'forum.pay');
      if (!payGate.ok) {
        return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: payGate.missing }, 409);
      }
      const messageIdParam = c.req.param('id');
      if (!MESSAGE_ID_RE.test(messageIdParam)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const messageId = messageIdParam.toLowerCase();
      const parsed = invoiceBody.safeParse(await c.req.json().catch(() => null));
      const bodyShown = parsed.success
        ? shownFiatFromBody(parsed.data)
        : { pinned: false as const };
      const heart = parsed.success && parsed.data.heart === true;
      if (!parsed.success || bodyShown === null) {
        await persistInvoiceAttempt(
          deps.store,
          invoiceAttemptBase({
            messageId,
            payerAccountId: account.id,
            heart,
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
          }),
        );
        return c.json({ error: POSITIVE_SATS_BODY_ERROR }, 400);
      }
      const amountMsat = parsed.data.sats * 1000;
      const invoiceText = normalizeForumText(parsed.data.text ?? '');
      if (invoiceText === null) {
        // Refused before the spot check: the sent amounts are unchecked, so unpinned.
        await persistInvoiceAttempt(
          deps.store,
          invoiceAttemptBase({
            messageId,
            payerAccountId: account.id,
            heart,
            authorAccountId: UNKNOWN_ACCOUNT_ID,
            amountSats: parsed.data.sats,
            shown: { ...bodyShown, pinned: false },
            lightningAddress: null,
            zapRequest: null,
            result: 'bad_body',
            httpStatus: 400,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
          }),
        );
        return c.json({ error: `Text must be 1–${MESSAGE_MAX_LENGTH} characters` }, 400);
      }
      if (amountMsat > GIFT_INVOICE_MAX_MSAT) {
        await persistInvoiceAttempt(
          deps.store,
          invoiceAttemptBase({
            messageId,
            payerAccountId: account.id,
            heart,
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
          }),
        );
        return c.json({ error: POSITIVE_SATS_BODY_ERROR }, 400);
      }
      // A pinned amount becomes the gift's settlement snapshot, which funds a
      // fiat credit and sets each giver's claim. Bound it by the server spot;
      // an amount that cannot be checked mints nothing (fail closed).
      const checkedShown = await spotCheckedShown(deps, bodyShown, parsed.data.sats);
      if (!checkedShown.ok) {
        await persistInvoiceAttempt(
          deps.store,
          invoiceAttemptBase({
            messageId,
            payerAccountId: account.id,
            heart,
            authorAccountId: UNKNOWN_ACCOUNT_ID,
            amountSats: parsed.data.sats,
            shown: checkedShown.shown,
            lightningAddress: null,
            zapRequest: null,
            result: checkedShown.result,
            httpStatus: checkedShown.status,
            pr: null,
            paymentHash: null,
            description: null,
            descriptionHash: null,
            isNip57Invoice: false,
          }),
        );
        return c.json({ error: checkedShown.error }, checkedShown.status);
      }
      const bodyChecked = checkedShown.shown;
      const issueInvoice = async (lockedStore: MessageStore): Promise<Response> => {
        // The session was resolved before a potentially slow invoice mint. A
        // merge that won the account lock may have deleted this identity, so
        // do not persist or return an invoice for its stale id.
        if ((await deps.authStore.getAccount(account.id)) === undefined) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        const row = await lockedStore.getById(messageId);
        if (row === undefined || row.deletedAt !== null) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId,
              payerAccountId: account.id,
              heart,
              authorAccountId: UNKNOWN_ACCOUNT_ID,
              amountSats: parsed.data.sats,
              shown: bodyChecked,
              lightningAddress: null,
              zapRequest: null,
              result: 'not_found',
              httpStatus: 404,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: 'Not found' }, 404);
        }
        if (row.goalClosedAt instanceof Date) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: row.accountId ?? account.id,
              amountSats: parsed.data.sats,
              shown: bodyChecked,
              lightningAddress: null,
              zapRequest: null,
              result: 'credit_closed',
              httpStatus: 409,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: 'This credit no longer collects', code: 'credit_closed' }, 409);
        }
        // A gift to a collecting fiat credit is minted only with an amount in
        // the credit currency: shown by the payer, or pinned here at the spot.
        const creditShown = await creditGiftShown(deps, row, bodyChecked, parsed.data.sats);
        if (!creditShown.ok) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: row.accountId ?? account.id,
              amountSats: parsed.data.sats,
              shown: creditShown.shown,
              lightningAddress: null,
              zapRequest: null,
              result: creditShown.result,
              httpStatus: creditShown.status,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: creditShown.error }, creditShown.status);
        }
        const shown = creditShown.shown;
        if (row.accountId === null) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: account.id,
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
            }),
          );
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        if (row.eventId === null || row.eventId === '') {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: row.accountId,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: null,
              zapRequest: null,
              result: 'no_event',
              httpStatus: 400,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: 'This message cannot be paid yet' }, 400);
        }
        const author = await deps.authStore.getAccount(row.accountId);
        const receiving = author === undefined ? null : receivingAddress(author, deps.lnurlServer);
        if (author === undefined || receiving === null) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: row.accountId,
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
            }),
          );
          return c.json({ error: 'This message cannot be paid yet', code: CANNOT_RECEIVE }, 400);
        }
        const recipientPubkey = await deps.authStore.getNostrPublicKey(author.id);
        /* v8 ignore start -- payable notes have keys after the worker */
        if (recipientPubkey === undefined) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest: null,
              result: 'no_key',
              httpStatus: 400,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: 'This message cannot be paid yet' }, 400);
        }
        /* v8 ignore stop */
        const kek = deps.nostrKek;
        if (kek === undefined) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest: null,
              result: 'no_key',
              httpStatus: 503,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        // A wallet cannot pay its own invoice: no heart and no paid reply on the own note.
        // A reply there is posted unpaid with POST /messages.
        if (row.accountId === account.id && (heart || invoiceText !== '')) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest: null,
              result: heart ? 'self_heart' : 'self_reply',
              httpStatus: 400,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json(
            {
              error: heart
                ? 'You cannot send a heart to yourself'
                : 'A reply on your own note is free; post it without a payment',
            },
            400,
          );
        }
        // A heart is paid only fee-free in the app: without Spark invoices it is refused.
        if (heart && deps.sparkInvoices === undefined) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest: null,
              result: 'heart_unavailable',
              httpStatus: 503,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: HEART_UNAVAILABLE }, 503);
        }
        const refusal = forumRateLimitExempt(account)
          ? null
          : heart
            ? heartLimiter.check(account.id, row.id, deps.now())
            : invoiceLimiter.check(account.id, deps.now());
        if (refusal !== null) {
          c.header('Retry-After', retryAfterFor(refusal));
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest: null,
              result: 'rate_limited',
              httpStatus: 429,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: 'Too many payments' }, 429);
        }
        const relays = resolveZapRelays(process.env);
        const unsigned = buildZapRequest({
          recipientPubkey,
          eventId: row.eventId,
          amountMsat,
          relays,
          content: invoiceText,
        });
        let signed;
        try {
          await ensureAccountNostrKey(deps.authStore, account.id, kek);
          signed = await signEventForAccount(deps.authStore, account.id, kek, unsigned);
          /* v8 ignore next 4 -- keygen or sign failure */
        } catch {
          logEvent('nostr.sign.failed', { messageId: row.id });
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest: null,
              result: 'sign_failed',
              httpStatus: 503,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
            }),
          );
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
        const zapRequestJson = serializeZapRequest(signed);
        const zapRequest = signed as unknown as Record<string, unknown>;
        const zap = await requestZapInvoice({
          address: receiving.address,
          amountMsat,
          zapRequestJson,
          fetchImpl: lnurlServerFetch(deps.lnurlServer, fetchImpl, deps.authStore),
        });
        if (!zap.ok) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest,
              result: zap.reason,
              httpStatus: 400,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
              lnurlResponse: zap.lnurlResponse,
            }),
          );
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
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest,
              result: 'not_zap',
              httpStatus: 400,
              pr: zap.pr, // keep for debug; this is the exception to "failure rows have pr null"
              paymentHash: inspected?.paymentHash ?? null,
              description,
              descriptionHash,
              isNip57Invoice: false,
              lnurlResponse: zap.lnurlResponse,
            }),
          );
          return c.json({ error: AUTHOR_WALLET_CANNOT_RECEIVE, code: CANNOT_RECEIVE }, 400);
        }
        const sparkInvoice = await issueSparkInvoice(deps, receiving, {
          pr: zap.pr,
          paymentHash: inspected?.paymentHash ?? null,
          prAmountMsat: inspected?.amountMsat ?? null,
          amountSats: zap.amountSats,
          zapRequestJson,
        });
        // No Spark invoice for a heart: refuse, and never hand out or record `pr` as ok.
        if (heart && sparkInvoice === null) {
          await persistInvoiceAttempt(
            lockedStore,
            invoiceAttemptBase({
              messageId: row.id,
              payerAccountId: account.id,
              heart,
              authorAccountId: author.id,
              amountSats: parsed.data.sats,
              shown,
              lightningAddress: receiving.address,
              zapRequest,
              result: 'heart_unavailable',
              httpStatus: 503,
              pr: null,
              paymentHash: null,
              description: null,
              descriptionHash: null,
              isNip57Invoice: false,
              lnurlResponse: zap.lnurlResponse,
            }),
          );
          return c.json({ error: HEART_UNAVAILABLE }, 503);
        }
        if ((await deps.authStore.getAccount(account.id)) === undefined) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        await persistInvoiceAttempt(
          lockedStore,
          invoiceAttemptBase({
            messageId: row.id,
            payerAccountId: account.id,
            heart,
            authorAccountId: author.id,
            amountSats: parsed.data.sats,
            shown,
            lightningAddress: receiving.address,
            zapRequest,
            result: 'ok',
            httpStatus: 200,
            pr: zap.pr,
            paymentHash: inspected?.paymentHash ?? null,
            description,
            descriptionHash,
            isNip57Invoice: true,
            lnurlResponse: zap.lnurlResponse,
          }),
        );
        return c.json({ pr: zap.pr, amountSats: zap.amountSats, sparkInvoice }, 200);
      };
      return withPayerMessageLocks(deps.store, account.id, messageIdParam, issueInvoice);
    });
}
