/**
 * Persistence for the public member forum.
 *
 * v1 default is in-memory. Production boot injects Postgres when
 * `DATABASE_URL` is set. List queries never select the `photo` bytea column —
 * only `(photo IS NOT NULL) AS has_photo`. Bytes are loaded via {@link MessageStore.getPhoto}.
 * `video_content_type` (MIME) lives in Postgres; video bytes live on disk under
 * `MEDIA_DIR`, not as bytea. Extra stills (indices 1–9) live in
 * `message_extra_photo`; photo 0 stays on `message.photo`. List queries never
 * select extra or photo bytea.
 */

import { isUniqueViolation, type SqlClient } from '@/lib/auth/sql';
import type { AccountRole } from '@/lib/auth/store';
import { nip19 } from 'nostr-tools';
import { fiatAmountToCents } from '@/lib/credit-repayment';
import { TRANSLATION_SCHEMA_SQL } from '@/lib/translation-store';
import type { FetchFn } from '@/lib/btc-usd-candles';
import type { FiatAmounts } from '@/lib/money';
import type { PostDayCount } from '@/lib/post-stats';
import { postgresTextArrayLiteral } from '@/lib/postgres-text-array';
import { canonicalGoalAmount, type GoalCurrency, type GoalFiatCode } from '@/lib/goal-rate';
import { logEvent } from '@/lib/log';
import {
  forumContentFingerprint,
  MESSAGE_LIST_LIMIT,
  unsignedNostrDefaults,
  type ForumFeedMode,
  type ForumPhoto,
  type ForumPhotoContentType,
  type IndexedForumPhoto,
  type IndexedForumPhotoType,
  type MessageRow,
  type MessageShopAccount,
  type NostrPublishState,
} from '@/lib/message';
import {
  placeCountryCode,
  placesMatch,
  type ForumPlace,
  type ForumPlaceAddress,
} from '@/lib/place';
import { isListedShop, shopPlaceProblem, shopTextProblem } from '@/lib/shop-place';

export type { ForumFeedMode };
import { kind1ContentWithHashtags } from '@/lib/nostr/event';
import { normalizeSignedEvent } from '@/lib/nostr/publish';
import { InMemoryFiatStore, type FiatRateBook } from '@/lib/usd-fiat-store';
import {
  removeForumVideo,
  writeForumVideo,
  type ForumVideo,
  type ForumVideoContentType,
} from '@/lib/video';

/** Live top-level shop note with its current till account. */
export type ShopNoteRef = { id: string; accountId: string; text: string };

/** One row of {@link MessageStore.listShopPins}. */
export interface ShopPinRow {
  /** Note id. */
  id: string;
  /** Stored note text. */
  text: string;
  /** Pin with coordinates, label and structured address (copies). */
  place: ForumPlace;
  /** Listed shop npub, or null when the note is not a listed shop. */
  shopNpub: string | null;
  /** Type of photo 0, or null when the note has no photo of a known type. */
  photoContentType: ForumPhotoContentType | null;
}

/**
 * Live top-level notes with a current shop account.
 *
 * Does not filter the shop hashtag; callers apply
 * {@link textHasHashtagToken}. Shared so other stores read the same note set.
 */
export const LIVE_ASSIGNED_SHOPS_SQL = `SELECT id, shop_account_id, text
FROM message
WHERE parent_id IS NULL AND deleted_at IS NULL AND shop_account_id IS NOT NULL`;

/**
 * One grant or repayment movement for an account's outstanding loan ledger.
 *
 * `sats` is always positive; the caller applies the sign. Omit a row when both
 * `owed` and `credit` are false. One receipt can set both flags when payer and
 * author are the same account — that is one row, not two.
 *
 * A grant copies the oldest indexed ingest line of that receipt on the same
 * note (`outcome = 'indexed'`, `receipt_id` equal to the receipt event id,
 * `message_id` equal to the receipt's note, oldest `created_at` then `id`).
 * That is the amount fixed when it was paid. A later ingest does not replace
 * it and does not fill a null column. No ingest row, or a null column, is
 * `null`. A repayment stores no fiat figure, so all four amounts are `null`.
 * The strings are the stored decimals. They are not priced again from sats
 * or from a rate.
 */
export interface LoanLedgerMovement {
  /** When the movement applies. */
  at: Date;
  /** Positive sats. The caller applies the sign. */
  sats: number;
  /** True when this account authored the note. */
  owed: boolean;
  /** True when this account is the grant payer or the repayment recipient. */
  credit: boolean;
  /** Tie-break: grants sort before repayments. */
  kind: 'grant' | 'repayment';
  /**
   * Stored USD of the oldest indexed ingest line of a grant's receipt on the
   * same note, the amount fixed when it was paid, or `null` when that column
   * is null, no such ingest exists, or the movement is a repayment. A later
   * ingest does not replace it.
   */
  amountUsd: string | null;
  /** Stored CHF. Same rule as {@link LoanLedgerMovement.amountUsd}. */
  amountChf: string | null;
  /** Stored EUR. Same rule as {@link LoanLedgerMovement.amountUsd}. */
  amountEur: string | null;
  /** Stored PHP. Same rule as {@link LoanLedgerMovement.amountUsd}. */
  amountPhp: string | null;
}

const MAX_PUBLISH_ATTEMPTS = 5;

/** Canonical UUID text, the only shape allowed into a `uuid[]` array literal. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Advisory-lock namespace reserved for account identities. */
const ACCOUNT_ADVISORY_LOCK_NAMESPACE = 21002101;

/** Advisory-lock namespace reserved for forum messages. */
const MESSAGE_ADVISORY_LOCK_NAMESPACE = 21002102;

/** Stable key segment shared by every per-account and per-message lock implementation. */
function advisoryLockKey(id: string): string {
  return UUID_RE.test(id) ? id.toLowerCase() : id;
}

interface PaymentFiatStoreOptions {
  fetchImpl?: FetchFn;
  fiatRates?: FiatRateBook;
  now?: () => number;
}

/** Text of one stored fiat column. A missing column stays `null`. */
function storedFiatText(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value);
}

function centsFromStoredAmount(value: string): bigint {
  if (!/^\d+\.\d{2}$/.test(value)) {
    throw new Error('stored fiat amount must have two decimals');
  }
  return BigInt(value.replace('.', ''));
}

function storedAmountFromCents(value: bigint): string {
  const digits = value.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function addStoredAmount(left: string | null, right: string | null): string | null {
  /* v8 ignore next 3 -- foldFiatColumn only calls this with two amounts */
  if (left === null || right === null) {
    return null;
  }
  return storedAmountFromCents(centsFromStoredAmount(left) + centsFromStoredAmount(right));
}

/**
 * One payment-fiat column. Extra sats of 0 or a null delta leave it.
 * A null column takes the delta as-is. Both sides add. Never assigns NULL
 * over a stored total.
 */
function foldFiatColumn(
  current: string | null | undefined,
  delta: string | null,
  extraSats: number,
): string | null {
  const stored = current ?? null;
  if (extraSats === 0 || delta === null) {
    return stored;
  }
  if (stored === null) {
    return delta;
  }
  return addStoredAmount(stored, delta);
}

/** Collected-total column of a top-level note per fiat ask currency. */
const GOAL_FIAT_COLLECTED = {
  USD: 'amountUsd',
  CHF: 'amountChf',
  EUR: 'amountEur',
  PHP: 'amountPhp',
} as const satisfies Record<GoalFiatCode, keyof MessageRow>;

/**
 * Whether a top-level ask has collected its goal. This rule exists twice: here
 * for the in-memory store and in {@link goalReachedSql} for Postgres. Change both.
 *
 * A fiat ask (`goalCurrency` USD, CHF, EUR, or PHP with a typed `goalAmount`)
 * is reached when the total collected in that currency (the gift-time
 * snapshots on the note) reaches the typed amount rounded to cents. Sats do
 * not count for it, and a gift without a snapshot adds nothing (no fiat figure
 * is derived from sats). A typed amount that rounds to 0 cents is never reached.
 * Any other ask (BTC or legacy, or a fiat ask with no typed amount) is reached
 * when collected sats reach a positive `goalSats`.
 *
 * "Typed amount" means a decimal that parses to cents. A null, empty, or
 * unparsable `goalAmount` counts as no typed amount, so the sat rule applies.
 * That is the SQL rule too: `goal_amount` is numeric, so a value that does not
 * parse can only be NULL there. A collected total that does not parse (it can
 * only exist in memory) reaches nothing.
 *
 * @param row - Note after the latest gift was added.
 * @returns True when the goal is reached.
 */
function goalReached(row: MessageRow): boolean {
  const goal = typedFiatGoal(row);
  if (goal !== null) {
    const collected = fiatAmountToCents(row[goal.collected] ?? '0');
    return goal.cents > 0n && collected !== null && collected >= goal.cents;
  }
  const goalSats = row.goalSats;
  return typeof goalSats === 'number' && goalSats > 0 && row.sats >= goalSats;
}

/**
 * The typed goal of a fiat ask in cents, and its collected-total column.
 *
 * @param row - Top-level note.
 * @returns Null for a BTC or legacy ask, and for a fiat ask whose
 *   `goalAmount` is null, empty, or does not parse (see {@link goalReached}).
 */
function typedFiatGoal(
  row: MessageRow,
): { cents: bigint; collected: (typeof GOAL_FIAT_COLLECTED)[GoalFiatCode] } | null {
  const currency = typedFiatGoalCurrency(row);
  if (currency === null) {
    return null;
  }
  return {
    cents: fiatAmountToCents(row.goalAmount as string) as bigint,
    collected: GOAL_FIAT_COLLECTED[currency],
  };
}

/**
 * The currency of a fiat ask with a typed amount: the ask that
 * {@link goalReached} decides by the collected amount in that currency.
 *
 * @param row - Top-level note (`goalCurrency` and `goalAmount`).
 * @returns USD, CHF, EUR, or PHP; null for a BTC or legacy ask, and for a fiat
 *   ask whose `goalAmount` is null, empty, or does not parse.
 */
export function typedFiatGoalCurrency(
  row: Pick<MessageRow, 'goalCurrency' | 'goalAmount'>,
): GoalFiatCode | null {
  const currency = row.goalCurrency;
  if (currency === null || currency === undefined || currency === 'BTC') {
    return null;
  }
  return fiatAmountToCents(row.goalAmount ?? '') === null ? null : currency;
}

/**
 * The credit currency of a fiat credit that is still collecting: a repayable
 * ask (`goalRepayable`) with a typed amount in USD, CHF, EUR, or PHP and no
 * `goalFundedAt` (closing a credit stamps it too). Every gift such a note
 * stores must carry an amount in that currency, pinned by the server
 * (`docs/fiat-amounts.md`): `POST /messages/:id/invoice` checks it when it
 * mints, and the zap settlement checks it again under the message lock.
 *
 * @param row - Top-level note, read under its lock where a decision depends on it.
 * @returns USD, CHF, EUR, or PHP; null for any other note.
 */
export function collectingFiatCreditCurrency(
  row: Pick<MessageRow, 'goalRepayable' | 'goalFundedAt' | 'goalCurrency' | 'goalAmount'>,
): GoalFiatCode | null {
  return row.goalRepayable === true && !(row.goalFundedAt instanceof Date)
    ? typedFiatGoalCurrency(row)
    : null;
}

/**
 * SQL form of {@link goalReached} for one `message` row. Change both together.
 *
 * Without `added`, it reads the stored totals. With `added`, it reads the
 * totals after one gift: that gift's sats, and its fiat delta only when the
 * gift has sats (the same fold as `foldFiatColumn` and the `fiat_*` updates).
 * A null fiat column or delta adds 0. The fiat goal is `ROUND(goal_amount, 2)`,
 * which rounds half up like `fiatAmountToCents`. A NULL `goal_amount` is the
 * in-memory null, empty, or unparsable `goalAmount`: the sat rule applies.
 *
 * @param m - Qualifier of the `message` row (`message` or an alias).
 * @param added - SQL expressions of the gift being added, or null.
 * @returns A boolean SQL expression.
 */
function goalReachedSql(
  m: string,
  added: { sats: string; usd: string; chf: string; eur: string; php: string } | null,
): string {
  const total = (column: string, delta: string): string =>
    added === null
      ? `COALESCE(${m}.${column}, 0)`
      : `COALESCE(${m}.${column}, 0) + CASE WHEN ${added.sats} = 0 THEN 0 ELSE COALESCE(${delta}, 0) END`;
  const sats = added === null ? `${m}.sats` : `${m}.sats + ${added.sats}`;
  return `(CASE
             WHEN ${m}.goal_currency IN ('USD','CHF','EUR','PHP') AND ${m}.goal_amount IS NOT NULL
             THEN ROUND(${m}.goal_amount, 2) > 0
              AND (CASE ${m}.goal_currency
                     WHEN 'USD' THEN ${total('fiat_usd', added?.usd ?? 'NULL')}
                     WHEN 'CHF' THEN ${total('fiat_chf', added?.chf ?? 'NULL')}
                     WHEN 'EUR' THEN ${total('fiat_eur', added?.eur ?? 'NULL')}
                     ELSE ${total('fiat_php', added?.php ?? 'NULL')}
                   END) >= ROUND(${m}.goal_amount, 2)
             ELSE ${m}.goal_sats IS NOT NULL AND ${m}.goal_sats > 0 AND ${sats} >= ${m}.goal_sats
           END)`;
}

/** Replies persist no ask. Top-level rows keep a legacy goalSats with null currency columns. */
function applyStoredGoal(stored: MessageRow): void {
  if (stored.parentId !== null) {
    stored.goalSats = null;
    stored.goalRepayable = null;
    stored.goalTermDays = null;
    stored.goalClosedAt = null;
    stored.goalDebtFrozen = false;
    stored.goalCurrency = null;
    stored.goalAmount = null;
    stored.goalAmountUsd = null;
    stored.goalAmountChf = null;
    stored.goalAmountEur = null;
    stored.goalAmountPhp = null;
    return;
  }
  stored.goalSats = stored.goalSats ?? null;
  stored.goalRepayable = stored.goalRepayable === true ? true : null;
  stored.goalTermDays = stored.goalTermDays ?? null;
  stored.goalClosedAt = stored.goalClosedAt ?? null;
  stored.goalDebtFrozen = stored.goalDebtFrozen === true;
  stored.goalCurrency = stored.goalCurrency ?? null;
  stored.goalAmount = stored.goalAmount ?? null;
  stored.goalAmountUsd = stored.goalAmountUsd ?? null;
  stored.goalAmountChf = stored.goalAmountChf ?? null;
  stored.goalAmountEur = stored.goalAmountEur ?? null;
  stored.goalAmountPhp = stored.goalAmountPhp ?? null;
}

function mapGoalCurrency(value: string | null | undefined): GoalCurrency | null {
  if (value === 'BTC' || value === 'USD' || value === 'CHF' || value === 'EUR' || value === 'PHP') {
    return value;
  }
  return null;
}

function mapGoalAmountText(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return canonicalGoalAmount(String(value));
}

function mapGoalFiatText(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const amount = Number(value);
  if (!Number.isFinite(amount)) {
    return null;
  }
  return amount.toFixed(2);
}

/**
 * Resolve the payment snapshot for a new forum row.
 *
 * An omitted snapshot is null for USD, CHF, EUR, and PHP. It is not priced
 * from a spot or from the daily rate book. A snapshot the caller passed,
 * including `null`, is returned unchanged.
 *
 * @param _sats - Whole sats on the row. Unused.
 * @param _createdAt - Row creation instant. Unused.
 * @param supplied - Caller snapshot, `null`, or omitted.
 * @param _options - Spot fetch and rate book. Unused.
 * @returns The caller snapshot, or `null` when it was omitted.
 */
async function resolvePaymentFiat(
  _sats: number,
  _createdAt: Date,
  supplied: FiatAmounts | null | undefined,
  _options: Required<PaymentFiatStoreOptions>,
): Promise<FiatAmounts | null> {
  if (supplied === undefined) {
    return null;
  }
  return supplied;
}

function kind1MissingPhotoUrl(event: Record<string, unknown> | null, messageId: string): boolean {
  if (event === null) {
    return true;
  }
  const content = event['content'];
  return typeof content !== 'string' || !content.includes(`/messages/${messageId}/photo.`);
}

function kind1MissingVideoUrl(event: Record<string, unknown> | null, messageId: string): boolean {
  if (event === null) {
    return true;
  }
  const content = event['content'];
  return typeof content !== 'string' || !content.includes(`/messages/${messageId}/video.`);
}

function kind1MissingHashtags(
  event: Record<string, unknown> | null,
  extraHashtags: readonly string[] = [],
): boolean {
  if (event === null) {
    return true;
  }
  const content = event['content'];
  return (
    typeof content !== 'string' || kind1ContentWithHashtags(content, extraHashtags) !== content
  );
}

const POSIX_REGEX_META = /[\\^$.|?*+()[\]{}]/g;

function posixHashtagTokenPattern(name: string): string {
  return `#${name.toLowerCase().replace(POSIX_REGEX_META, '\\$&')}([^a-z0-9_]|$)`;
}

/**
 * Whether `text` contains a hashtag token `#name` (case-insensitive).
 * The next character must not be `[A-Za-z0-9_]`, so `#bitcoiners` does
 * not match `bitcoin`.
 *
 * @param text - Stored note body.
 * @param name - Hashtag name without `#`.
 * @returns `true` when the token is present.
 */
export function textHasHashtagToken(text: string, name: string): boolean {
  const escaped = name.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
  return new RegExp(`#${escaped}(?![A-Za-z0-9_])`, 'i').test(text);
}

const SHOP_HASHTAG = '21GiftsShop';

function assignedShopAccountId(row: MessageRow): string | null {
  return row.shopAccount === undefined || row.shopAccount === null ? null : row.shopAccount.id;
}

function isLiveShopNote(row: MessageRow): boolean {
  return (
    row.parentId === null && row.deletedAt === null && textHasHashtagToken(row.text, SHOP_HASHTAG)
  );
}

function isAccountShop(row: MessageRow, accountId: string): boolean {
  if (!isLiveShopNote(row)) {
    return false;
  }
  const assigned = assignedShopAccountId(row);
  if (assigned !== null) {
    return assigned === accountId;
  }
  return row.accountId === accountId;
}

function isPubkeyShop(row: MessageRow, key: string): boolean {
  return (
    isLiveShopNote(row) &&
    row.accountId === null &&
    assignedShopAccountId(row) === null &&
    row.authorPubkey !== null &&
    row.authorPubkey.toLowerCase() === key
  );
}

function isLiveCreditNote(row: MessageRow): boolean {
  return row.parentId === null && row.deletedAt === null && row.goalRepayable === true;
}

function isAccountCredit(row: MessageRow, accountId: string): boolean {
  return isLiveCreditNote(row) && row.accountId === accountId;
}

function isPubkeyCredit(row: MessageRow, key: string): boolean {
  return (
    isLiveCreditNote(row) &&
    row.accountId === null &&
    row.authorPubkey !== null &&
    row.authorPubkey.toLowerCase() === key
  );
}

function extraHashtagBindings(
  extraHashtagsByAccountId: ReadonlyMap<string, readonly string[]> | undefined,
): { accountIds: string[]; patterns: string[] } | null {
  if (extraHashtagsByAccountId === undefined || extraHashtagsByAccountId.size === 0) {
    return null;
  }
  const accountIds: string[] = [];
  const patterns: string[] = [];
  for (const [accountId, names] of extraHashtagsByAccountId) {
    for (const name of names) {
      accountIds.push(accountId);
      patterns.push(posixHashtagTokenPattern(name));
    }
  }
  return { accountIds, patterns };
}

function pendingKind1LacksBitcoinTag(event: Record<string, unknown> | null): boolean {
  if (event === null) {
    return true;
  }
  const tags = event['tags'];
  if (!Array.isArray(tags)) {
    return true;
  }
  return !tags.some((tag) => Array.isArray(tag) && tag[0] === 't' && tag[1] === 'bitcoin');
}

/**
 * Rows per query when {@link PostgresMessageStore.listFeed} filters by country:
 * the largest page `GET /messages` serves, so a full page usually needs one query.
 */
const COUNTRY_FEED_BATCH = MESSAGE_LIST_LIMIT;

/**
 * Keyset page query for {@link MessageStore.listFeed}.
 */
export type MessageFeedQuery = {
  /** Page size (1..200). */
  limit: number;
  /** Server-side feed filter. */
  mode: ForumFeedMode;
  /** Exclusive keyset cursor, or `null` for the first page. */
  cursor: { k: 't'; c: Date; i: string } | { k: 's'; s: number; c: Date; i: string } | null;
  /** Account ids at least moderator; used only when mode==='active'. */
  staffAccountIds: ReadonlySet<string>;
  /** Optional hashtag name without `#`. When set, only notes whose `text` contains that token. */
  hashtag?: string;
  /**
   * Optional ISO 3166-1 alpha-2 code. When set, only notes whose pin lies in
   * that country ({@link placeCountryCode}); a note without a pin never matches.
   */
  country?: string;
};

/** Top-level list row with computed reply count. */
export interface MessageListRow extends MessageRow {
  /**
   * Live attributed children (`parentId` match, `deletedAt` null, and either
   * an account or a recorded zapper pubkey).
   */
  replyCount: number;
}

/** Live totals for one 21.gifts author. Soft-deleted and Damus-only rows excluded. */
export interface AccountMessageCounts {
  /** Live top-level notes (`parentId === null`). */
  postCount: number;
  /** Live replies (`parentId !== null`). */
  replyCount: number;
}

/** One stored change of shop-note text, place, or shop account. */
export interface MessageEditRow {
  /** Opaque unique history id. */
  id: string;
  /** Message this row belongs to. */
  messageId: string;
  /** Staff account that made the change. */
  actorId: string;
  /** When the change was stored. */
  createdAt: Date;
  /** Which field changed. SQL `shop_account` stays `shop_account`. */
  field: 'text' | 'place' | 'shop_account';
  /** Value before the write (`null` when clearing). */
  before: unknown;
  /** Value after the write (`null` when clearing). */
  after: unknown;
}

/**
 * Persistence port for forum messages.
 */
export interface MessageStore {
  /**
   * Newest **top-level** notes first (`parent_id IS NULL`, `createdAt` desc,
   * then `id` desc), capped at `limit`. Each row includes `replyCount` of
   * live attributed children (`deletedAt` null and either an account or a
   * recorded zapper pubkey).
   * Rows include `hasPhoto`, `hasVideo`, and `videoContentType` but never
   * photo or video bytes. Replies are never listed.
   *
   * @param limit - Maximum rows to return.
   * @returns Message list rows (caller-owned copies).
   */
  listLatest(limit: number): Promise<MessageListRow[]>;

  /**
   * One keyset page of **top-level** live notes (`parent_id IS NULL`,
   * `deletedAt` null) for GET `/messages`. Same `replyCount` as
   * {@link listLatest} (live attributed direct children). Never
   * selects `photo` bytea. Replies and soft-hidden rows are excluded.
   * Name-copy profile notes without a photo, extra stills, or video are omitted
   * (Postgres via the name-copy NOT EXISTS; in-memory when the provider returns
   * those ids).
   * A real About me stays.
   *
   * @param query - Mode, limit, exclusive cursor, staff ids (`active` only), and optional hashtag and country.
   * @returns At most `query.limit` list row copies.
   */
  listFeed(query: MessageFeedQuery): Promise<MessageListRow[]>;

  /**
   * Oldest attributed replies first for a parent note id (either an account
   * or a recorded zapper pubkey). Null-account rows whose pubkey is not a
   * zapper, and rows with neither identity, are omitted; `getById` still
   * returns them. When `includeHidden` is not `true`, live rows only
   * (`deletedAt` null). When `true`, hidden children are included.
   *
   * @param parentId - Parent message id.
   * @param limit - Maximum rows (default 200).
   * @param includeHidden - When `true`, omit the live-only filter.
   * @returns Reply rows (caller-owned copies).
   */
  listReplies(parentId: string, limit?: number, includeHidden?: boolean): Promise<MessageRow[]>;

  /**
   * Newest live replies with a non-empty event id, even when the parent is
   * outside {@link listLatest}. No zapper-attribution filter. Live rows only
   * (`deletedAt` null). Rows never include photo or video bytes.
   *
   * @param limit - Maximum rows.
   * @returns Reply rows (caller-owned copies).
   */
  listRecentReplies(limit: number): Promise<MessageRow[]>;

  /**
   * Direct-child ids of `parentId` (any `deletedAt`), newest not required.
   * Empty array when the parent id is unknown or has no children.
   *
   * @param parentId - Parent message id.
   * @returns Child id strings (any hide stamp).
   */
  listChildIds(parentId: string): Promise<string[]>;

  /**
   * Newest-first forum rows for operator debug (`createdAt` desc, then `id`
   * desc), capped at `limit`. Includes top-level notes **and** replies, live
   * **and** soft-hidden (`deletedAt` set). Rows include `hasPhoto` /
   * `hasVideo` / `videoContentType` but never photo or video bytes.
   *
   * @param limit - Maximum rows to return.
   * @returns Message row copies.
   */
  listDebug(limit: number): Promise<MessageRow[]>;

  /**
   * Living notes and replies per UTC day (`deletedAt` null). Top-level notes
   * and replies count the same. Soft-hidden rows are omitted. Days with no
   * rows are absent. Photo and video bytes are not read.
   *
   * @returns One entry per day that has a living row, oldest day first.
   */
  postCountsByUtcDay(): Promise<PostDayCount[]>;

  /**
   * Newest-hidden-first forum rows for the staff hidden log (`deletedAt`
   * desc, then `id` desc), capped at `limit`. Only rows with `deletedAt`
   * set. Includes top-level notes **and** replies. Rows include `hasPhoto` /
   * `hasVideo` / `videoContentType` but never photo or video bytes.
   *
   * @param limit - Maximum rows to return.
   * @returns Message row copies.
   */
  listHidden(limit: number): Promise<MessageRow[]>;

  /**
   * Up to two stored message ids whose string form starts with `prefix`
   * (case-insensitive). Includes soft-hidden rows (`deletedAt` set). Does
   * not require a UUID.
   *
   * @param prefix - Hex prefix; lowercased, not trimmed.
   * @returns At most two id strings in stored form.
   */
  listIdsByPrefix(prefix: string): Promise<string[]>;

  /**
   * Live top-level notes that have both place coordinates (`parent_id` null,
   * `deleted_at` null, both `place_lat` and `place_lng` set), newest
   * `createdAt` then `id` first, capped at `limit`. Never selects `photo`
   * bytea. Replies and hidden notes are excluded.
   *
   * @param limit - Maximum rows to return.
   * @returns Pin rows (caller-owned copies).
   */
  listPlaces(limit: number): Promise<
    Array<{
      id: string;
      name: string;
      createdAt: Date;
      lat: number;
      lng: number;
      label: string | null;
      address: ForumPlaceAddress | null;
      accountId: string | null;
      /** True when the note text contains the shop tag. */
      shop: boolean;
      /** Listed shop identity, or null. */
      shopNpub: string | null;
    }>
  >;

  /**
   * Live top-level shop pins for the public shop list: `parent_id` null,
   * `deleted_at` null, both coordinates set, the `#21GiftsShop` token, a
   * till account and a shop identity. Newest `createdAt` then `id` first,
   * capped at `limit`. Never selects photo bytes. `shopNpub` is set only for
   * a listed shop (same rule as {@link MessageStore.listPlaces}); callers
   * still apply the map's completeness gate.
   *
   * @param limit - Maximum rows to return.
   * @returns Shop pin rows (caller-owned copies).
   */
  listShopPins(limit: number): Promise<ShopPinRow[]>;

  /**
   * Live top-level notes with a current `shop_account_id` (`parent_id` null,
   * `deleted_at` null, `shop_account_id` not null). Does not filter the
   * shop hashtag — callers apply {@link textHasHashtagToken}.
   *
   * @returns Note id, assigned account id, and text (caller-owned).
   */
  listLiveAssignedShops(): Promise<ShopNoteRef[]>;

  /**
   * Persist a new message row and optional photo, video, and extra stills.
   *
   * When `photo` or `video` is present, `row.accountId` is not null, and
   * `row.eventId` is null, stores `content_fp` from
   * {@link forumContentFingerprint} (video bytes win when both exist; extras
   * are hashed only for a still gallery). A live unique-index hit with the
   * same pin returns the existing row instead of inserting a second note and
   * does not insert extras. A different pin throws
   * `place conflicts with live media`.
   * Rows that already carry an `eventId` leave `content_fp` null.
   *
   * `extraPhotos` are indices 1..length (max 9). Empty/omitted = none. When
   * `video` is set, extras are ignored. When extras are non-empty, `photo`
   * (index 0) is required.
   *
   * A non-null `parentId` requires a live parent (`deletedAt` null). A missing
   * or soft-hidden parent throws and does not insert. An existing-id hit still
   * returns the stored row even if that row's parent was later deleted.
   *
   * Top-level rows persist `goalSats` when the value is a positive integer.
   * A non-null `parentId` stores `goalSats` null even when the incoming row
   * carried a positive ask. Top-level rows persist `goalRepayable` as `true`
   * or SQL NULL (never `false`). A non-null `parentId` stores `goalRepayable`
   * null even when the incoming row carried `true`. Top-level rows persist
   * `goalTermDays` as a whole number of days or SQL NULL. A non-null
   * `parentId` stores `goalTermDays` null even when the incoming row carried
   * a term. Top-level rows persist
   * `place` when set. A non-null `parentId` stores `place` null even when the
   * incoming row carried a pin.
   *
   * @param row - Fully formed row (id, account, name snapshot, text, time, hasPhoto).
   * @param photo - Optional decoded photo (copied into storage; index 0).
   * @param video - Optional forum video (MIME on the row; bytes via `writeForumVideo` / disk).
   * @param extraPhotos - Optional extra stills (indices 1..n, max 9).
   * @returns The stored row (a copy is fine) with `hasPhoto` set from `photo`,
   *   `photoCount` from photo 0 plus extras, and `hasVideo` / `videoContentType`
   *   from `video`. On media collapse, the existing live row (possibly a
   *   different id than `row.id`).
   */
  create(
    row: MessageRow,
    photo?: ForumPhoto,
    video?: ForumVideo,
    extraPhotos?: readonly ForumPhoto[],
    fiat?: FiatAmounts | null,
  ): Promise<MessageRow>;

  /**
   * Oldest live row for the same account, parent, and content fingerprint.
   *
   * Top-level: `parentId === null` matches `parent_id IS NULL`. Soft-deleted
   * rows are ignored. Order is `created_at ASC, id ASC`.
   *
   * @param accountId - Author account id.
   * @param parentId - Parent note id, or `null` for top-level.
   * @param contentFp - {@link forumContentFingerprint} hex.
   * @returns The oldest matching live row, or `undefined`.
   */
  findLiveByAccountContent(
    accountId: string,
    parentId: string | null,
    contentFp: string,
  ): Promise<MessageRow | undefined>;

  /**
   * Whether `accountId` has at least one live forum row that is not `excludeId`.
   * Live = `deletedAt` null and `accountId` equals the argument (Damus-only
   * `accountId: null` rows never match). `excludeId` is the auto profile note
   * id; `null` excludes nothing extra. Replies count.
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching live row exists.
   */
  accountHasLivePost(accountId: string, excludeId: string | null): Promise<boolean>;

  /**
   * Whether `accountId` has at least one live **top-level** forum row that
   * is not `excludeId`. Live = `deletedAt` null, `parentId` null, and
   * `accountId` equals the argument (Damus-only `accountId: null` rows
   * never match). `excludeId` is the auto profile note id; `null` excludes
   * nothing extra. Replies do not count.
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching live top-level row exists.
   */
  accountHasLiveTopLevelPost(accountId: string, excludeId: string | null): Promise<boolean>;

  /**
   * Whether `accountId` has at least one **top-level** forum row that is not
   * `excludeId`, live or soft-hidden. `parentId` null and `accountId` equals
   * the argument (Damus-only `accountId: null` rows never match). `excludeId`
   * is the auto profile note id; `null` excludes nothing extra. Replies do
   * not count. `false` means the account's next note is its first post.
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching top-level row exists.
   */
  accountHasTopLevelPost(accountId: string, excludeId: string | null): Promise<boolean>;

  /**
   * Insert a text-only top-level note as the account's free first post.
   *
   * Inserts only when {@link accountHasTopLevelPost} is `false` for
   * `row.accountId` and `excludeId` at write time. Two concurrent calls for
   * the same account store at most one row; the other returns `undefined`.
   * Postgres marks the row `first_post_free` (unique per account). The row
   * must be top-level with a non-null `accountId`; photo, video, and extra
   * stills are not accepted.
   *
   * @param row - Fully formed top-level row (`parentId` null, `accountId` set).
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns The stored row, or `undefined` when the account already has a top-level note.
   * @throws Error `first post must be a top-level note of an account` for a reply or a null account.
   */
  createFirstPost(row: MessageRow, excludeId: string | null): Promise<MessageRow | undefined>;

  /**
   * Whether `accountId` has at least one live **top-level** forum row that
   * is not `excludeId` and has media (photo 0, extra stills, or video).
   * Live = `deletedAt` null, `parentId` null, and `accountId` equals the
   * argument (Damus-only `accountId: null` rows never match). `excludeId`
   * is the auto profile note id; `null` excludes nothing extra. Replies
   * do not count.
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching live top-level media row exists.
   */
  accountHasLiveTopLevelMediaPost(accountId: string, excludeId: string | null): Promise<boolean>;

  /**
   * Newest live top-level photo or video for `accountId`, including the
   * About-me note. Not capped by the public list size.
   *
   * @param accountId - Author account id.
   * @returns Message id, or `null` when none.
   */
  latestLiveTopLevelMediaId(accountId: string): Promise<string | null>;

  /**
   * Whether the account already received the one-time welcome gift: a
   * `Welcome` reply authored by `platformAccountId` — the platform or the Fond
   * account — under one of the account's notes (live or soft-hidden, so a
   * hidden note or marker still counts).
   *
   * @param accountId - Member whose notes are checked.
   * @param platformAccountId - Platform or Fond account id.
   * @returns `true` when such a reply exists.
   */
  accountHasWelcomeGift(accountId: string, platformAccountId: string): Promise<boolean>;

  /**
   * Live post/reply totals for one 21.gifts author.
   *
   * Live = `deletedAt` null and `accountId` equals the argument (Damus-only
   * `accountId: null` rows never match). `postCount` is `parentId === null`;
   * `replyCount` is `parentId !== null`. One query; not derived from a
   * capped list.
   *
   * @param accountId - Author account id.
   * @returns `{ postCount, replyCount }` (zeros when the account has no live rows).
   */
  countByAccount(accountId: string): Promise<AccountMessageCounts>;

  /**
   * Live post/reply totals for one external Nostr author.
   *
   * Live = `deletedAt` null, `accountId` null, and `authorPubkey` matching
   * `pubkey` case-insensitively. `postCount` is live top-level (`parentId`
   * null) and is always public. `replyCount` is 0 when `pubkey` is not a
   * recorded zapper; otherwise the uncapped count of live public replies
   * (`parentId` not null). One query; not derived from a capped list.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @returns `{ postCount, replyCount }` (zeros when the pubkey has no live rows).
   */
  countByPubkey(pubkey: string): Promise<AccountMessageCounts>;

  /**
   * Uncapped count of live attributed direct children of `parentId`.
   *
   * Live = `deletedAt` null. Attributed = `accountId` not null, or
   * `authorPubkey` is a recorded zapper. Unknown `parentId` is 0. Not
   * derived from a capped list.
   *
   * @param parentId - Parent message id.
   * @returns Count of matching children (0 when none or the id is unknown).
   */
  countAttributedReplies(parentId: string): Promise<number>;

  /**
   * Newest live top-level notes for `accountId` (`parentId` null,
   * `deletedAt` null), capped at `limit`, with `replyCount` of live
   * attributed children (`deletedAt` null and either an account or a
   * recorded zapper pubkey).
   *
   * @param accountId - Author account id.
   * @param limit - Maximum rows to return.
   * @returns Message list rows (caller-owned copies).
   */
  listPostsByAccount(accountId: string, limit: number): Promise<MessageListRow[]>;

  /**
   * Newest live top-level notes for an external pubkey (`parentId` null,
   * `deletedAt` null, `accountId` null, `authorPubkey` matching
   * case-insensitively), capped at `limit`, with `replyCount` of live
   * attributed children (`deletedAt` null and either an account or a
   * recorded zapper pubkey).
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows to return.
   * @returns Message list rows (caller-owned copies).
   */
  listPostsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]>;

  /**
   * Uncapped count of live top-level shop notes for one 21.gifts account.
   *
   * A shop is `parentId` null, `deletedAt` null, and
   * {@link textHasHashtagToken}(`text`, `'21GiftsShop'`). It belongs to the
   * assigned shop account when one is set; otherwise to the author. A shop
   * assigned to someone else does not belong to the author. Not derived
   * from a capped list.
   *
   * @param accountId - Shop account id, or author account id when unassigned.
   * @returns Count of matching shops (0 when none).
   */
  countShopsByAccount(accountId: string): Promise<number>;

  /**
   * Newest live top-level shop notes for one 21.gifts account, capped at
   * `limit`, with `replyCount` of live attributed children (`deletedAt`
   * null and either an account or a recorded zapper pubkey). Same
   * ownership as {@link countShopsByAccount}.
   *
   * @param accountId - Shop account id, or author account id when unassigned.
   * @param limit - Maximum rows to return.
   * @returns Message list rows (caller-owned copies).
   */
  listShopsByAccount(accountId: string, limit: number): Promise<MessageListRow[]>;

  /**
   * Uncapped count of live top-level shop notes for one external Nostr
   * author.
   *
   * A shop is `parentId` null, `deletedAt` null, `accountId` null, shop
   * account unset, `authorPubkey` matching `pubkey` case-insensitively,
   * and {@link textHasHashtagToken}(`text`, `'21GiftsShop'`). A note
   * assigned to a member is not counted here. Not derived from a capped
   * list.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @returns Count of matching shops (0 when none).
   */
  countShopsByPubkey(pubkey: string): Promise<number>;

  /**
   * Newest live top-level shop notes for an external pubkey, capped at
   * `limit`, with `replyCount` of live attributed children (`deletedAt`
   * null and either an account or a recorded zapper pubkey). Same
   * ownership as {@link countShopsByPubkey}.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows to return.
   * @returns Message list rows (caller-owned copies).
   */
  listShopsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]>;

  /**
   * Uncapped count of live top-level credit notes for one 21.gifts account.
   *
   * A credit is `parentId` null, `deletedAt` null, and `goalRepayable`
   * exactly `true`. It belongs to the author (`accountId`), not the shop
   * account. Funded, unfunded, and still-live repaid notes all count. Not
   * derived from a capped list.
   *
   * @param accountId - Author account id.
   * @returns Count of matching credits (0 when none).
   */
  countCreditsByAccount(accountId: string): Promise<number>;

  /**
   * Newest live top-level credit notes for one 21.gifts account, capped at
   * `limit`, with `replyCount` of live attributed children (`deletedAt`
   * null and either an account or a recorded zapper pubkey). Same
   * ownership as {@link countCreditsByAccount}.
   *
   * @param accountId - Author account id.
   * @param limit - Maximum rows to return.
   * @returns Message list rows (caller-owned copies).
   */
  listCreditsByAccount(accountId: string, limit: number): Promise<MessageListRow[]>;

  /**
   * Uncapped count of live top-level credit notes for one external Nostr
   * author.
   *
   * A credit is `parentId` null, `deletedAt` null, `accountId` null,
   * `authorPubkey` matching `pubkey` case-insensitively, and
   * `goalRepayable` exactly `true`. Funded, unfunded, and still-live
   * repaid notes all count. Not derived from a capped list.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @returns Count of matching credits (0 when none).
   */
  countCreditsByPubkey(pubkey: string): Promise<number>;

  /**
   * Newest live top-level credit notes for an external pubkey, capped at
   * `limit`, with `replyCount` of live attributed children (`deletedAt`
   * null and either an account or a recorded zapper pubkey). Same
   * ownership as {@link countCreditsByPubkey}.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows to return.
   * @returns Message list rows (caller-owned copies).
   */
  listCreditsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]>;

  /**
   * Newest live replies for `accountId` (`parentId` not null, `deletedAt`
   * null), capped at `limit`. No `replyCount` — this is a member history
   * feed, not a thread.
   *
   * @param accountId - Author account id.
   * @param limit - Maximum rows to return.
   * @returns Reply rows (caller-owned copies).
   */
  listRepliesByAccount(accountId: string, limit: number): Promise<MessageRow[]>;

  /**
   * Newest live replies for an external pubkey (`parentId` not null,
   * `deletedAt` null, `accountId` null, `authorPubkey` matching
   * case-insensitively), capped at `limit`. Empty when `pubkey` is not a
   * recorded zapper — withheld rows are not included. No `replyCount`.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows to return.
   * @returns Reply rows (caller-owned copies).
   */
  listRepliesByPubkey(pubkey: string, limit: number): Promise<MessageRow[]>;

  /**
   * Load photo bytes for a message id.
   *
   * @param id - Message id.
   * @returns A copy of the photo, or `null` when missing / no photo.
   */
  getPhoto(id: string): Promise<ForumPhoto | null>;

  /**
   * Load one extra still (indices 1–9) for a message id.
   *
   * @param id - Message id.
   * @param index - Extra index (1–9). Values outside that range return `null`.
   * @returns A copy of the extra photo, or `null` when missing / out of range.
   */
  getExtraPhoto(id: string, index: number): Promise<ForumPhoto | null>;

  /**
   * Extra stills for a message id, ordered by index ascending.
   *
   * @param id - Message id.
   * @returns Copies of extras (length 0–9). Empty when none.
   */
  listExtraPhotos(id: string): Promise<ForumPhoto[]>;

  /**
   * Content types of the stills of a message id, without reading any photo
   * bytes: photo 0 and the extra stills, with the same type filter as the
   * Postgres {@link MessageStore.getPhoto} and
   * {@link MessageStore.listExtraPhotos}, each extra with its stored index.
   * Shop kind 0 uses it to build its picture and banner URLs.
   * A still with an unrecognized type is left out; each extra keeps the index
   * it is stored under, so a left-out still never shifts the ones after it.
   *
   * @param id - Message id.
   * @returns `photo` for photo 0 (`null` when missing / no photo / bad type)
   *   and `extras` for the extra stills with their stored index (1–9),
   *   ordered by index ascending (empty when none).
   */
  getPhotoContentTypes(
    id: string,
  ): Promise<{ photo: ForumPhotoContentType | null; extras: IndexedForumPhotoType[] }>;

  /**
   * Photo 0 and the extra stills of a message id with their bytes, as one
   * consistent set: what {@link MessageStore.getPhoto} and
   * {@link MessageStore.listExtraPhotos} would return, read at once.
   * {@link MessageStore.replacePhotos} swaps photo 0 and the extras together,
   * so two separate reads can return photo 0 of one set and the extras of
   * another; this read cannot. `GET /shops/:npub`, the OpenCryptoPay photo
   * push and the photo fingerprint of an `InMemoryShopIdentityStore` built
   * over a message store that is not an `InMemoryMessageStore` use it. A still with an
   * unrecognized type is left out; each extra keeps the index it is stored
   * under, so a left-out still never shifts the ones after it.
   *
   * @param id - Message id.
   * @returns `photo` for photo 0 (`null` when missing / no photo / bad type)
   *   and `extras` with their stored index (1–9), ordered by index ascending
   *   (empty when none); copies.
   */
  getPhotoSet(id: string): Promise<{ photo: ForumPhoto | null; extras: IndexedForumPhoto[] }>;

  /**
   * Delete a note, its direct replies, invoice attempts, zap receipts, photos,
   * and on-disk videos. A credit note that has received sats is never removed.
   *
   * @param id - Message id.
   * @returns True when a row was removed. False when it is missing or a credit with sats.
   */
  deleteById(id: string): Promise<boolean>;

  /**
   * Soft-hide a note and its direct replies by stamping `deletedAt` /
   * `deletedBy`. Does not remove rows, media, invoices, or zap receipts.
   *
   * @param id - Message id.
   * @param at - Hide timestamp (cloned onto newly tagged rows).
   * @param byAccountId - Staff account id recorded as `deletedBy`.
   * @param expectedSats - When set, hide only a live target whose `sats` still
   *   equals this value, and its replies only then, in one atomic step.
   * @returns `false` when no row has that id; `true` when the id exists
   *   (already tagged or newly tagged). An already-tagged target keeps its
   *   original stamps; untagged direct replies get this call's `at`/`by`.
   *   With `expectedSats`, `false` also means nothing changed because the
   *   target is already tagged or its `sats` moved.
   */
  markDeleted(id: string, at: Date, byAccountId: string, expectedSats?: number): Promise<boolean>;

  /**
   * Unhide a note by clearing `deletedAt` / `deletedBy`. Inverse of
   * {@link MessageStore.markDeleted}'s cascade: when the target is hidden,
   * also clears every **direct** child whose stamps match the target's
   * (same instant and same staff) before the target is cleared. Already-live
   * targets are a no-op for children. Does not remove rows, media, invoices,
   * or zap receipts.
   *
   * @param id - Message id.
   * @returns `false` when no row has that id; `true` when the id exists
   *   (hidden or already live).
   */
  markUndeleted(id: string): Promise<boolean>;

  /**
   * Set, replace, or clear the stored map pin. Writes `place_lat` /
   * `place_lng` / `place_label` and the five address columns (in-memory
   * `place`). Does not change text, sats, goals, media, hide stamps, event
   * ids, or publish state.
   *
   * A hidden row is not living: nothing is written. In memory that is
   * `deletedAt !== null` before any mutation. Postgres puts
   * `deleted_at IS NULL` on every writing `WHERE` and on the locked CTE.
   *
   * When `SqlClient.transaction` is present, the shop pair rule runs on the
   * locked text before the UPDATE. A null pin, or a pin `shopPlaceProblem`
   * rejects, skips the text check. A complete pin returns `shopTextProblem`
   * of that locked text, and the string is returned with nothing written
   * (the empty transaction commits). Without `transaction`, Postgres does
   * not apply the pair rule.
   *
   * @param id - Message id.
   * @param place - Pin to store, or `null` to store SQL NULL / `place: null`.
   * @param edit - When set, and the pin actually changes, the history row is
   *   written in the same step as the pin. An unchanged pin writes no
   *   history. A pair-rule rejection writes no history.
   * @returns The shop-place error string when the pair rule rejects (nothing
   *   written); `false` when no living row has that id; `true` when the
   *   place columns were written or the living pin is unchanged.
   */
  setPlace(id: string, place: ForumPlace | null, edit?: MessageEditRow): Promise<boolean | string>;

  /**
   * Set, replace, or clear the linked 21.gifts shop account. Writes only
   * `shop_account_id` (in-memory `shopAccount`). Does not change text, sats,
   * goals, place, media, hide stamps, event ids, or publish state. No shop
   * pair check.
   *
   * A hidden or missing row writes nothing and returns `false`. Postgres puts
   * `deleted_at IS NULL` on the writing `WHERE` and on the locked CTE.
   *
   * @param id - Message id.
   * @param account - Account snapshot to store, or `null` to clear.
   * @param edit - When set, and the account actually changes, the history row
   *   is written in the same step. An unchanged account writes no history.
   * @returns `false` when no living row has that id; `true` when the column
   *   was written.
   */
  setShopAccount(
    id: string,
    account: { id: string; username: string; name: string } | null,
    edit?: MessageEditRow,
  ): Promise<boolean>;

  /**
   * Append one edit-history row. Does not change the message. The stored
   * `before` / `after` values are copies.
   *
   * @param row - History row to store.
   */
  appendEdit(row: MessageEditRow): Promise<void>;

  /**
   * Edit history for one message. Newest `createdAt` then `id` first.
   * Missing message → `[]`. Caller-owned copies.
   *
   * @param messageId - Message id.
   * @returns History row copies, newest first.
   */
  listEdits(messageId: string): Promise<MessageEditRow[]>;

  /**
   * Direct children of `parentId` (`parentId` match), including hidden,
   * Damus-only (`accountId` null), and gift-only rows. Oldest `createdAt`
   * then `id` first. Missing parent → `[]`.
   *
   * @param parentId - Parent message id.
   * @returns Child row copies (caller-owned).
   */
  listDirectChildren(parentId: string): Promise<MessageRow[]>;

  /** One row by id, or `undefined`. */
  getById(id: string): Promise<MessageRow | undefined>;

  /**
   * The rows of several ids in one read, each as {@link getById} returns it.
   *
   * @param ids - Message ids (uuid on Postgres); an empty list reads nothing.
   * @returns The rows that exist, in no particular order; missing ids are left out.
   */
  getByIds(ids: readonly string[]): Promise<MessageRow[]>;

  /** One row by Nostr event id, or `undefined`. */
  getByEventId(eventId: string): Promise<MessageRow | undefined>;

  /**
   * Published note event ids (non-null) for inbound reply REQ, newest first.
   * Top-level only (`parentId` null).
   *
   * @param limit - Max ids.
   * @returns Event id strings.
   */
  listPublishedEventIds(limit: number): Promise<string[]>;

  /**
   * Claim unsigned pending rows (`eventId` null) for signing.
   *
   * @param limit - Max rows.
   * @param nowMs - Clock.
   * @param leaseMs - Lease duration.
   */
  claimUnsigned(limit: number, nowMs: number, leaseMs: number): Promise<MessageRow[]>;

  /**
   * Claim signed-but-unpublished pending rows for fan-out.
   */
  claimUnpublished(limit: number, nowMs: number, leaseMs: number): Promise<MessageRow[]>;

  /**
   * Pending signed rows whose stored kind:1 lacks `t=bitcoin` (no lease).
   * Oldest `createdAt` then `id` first. Includes `nostrEvent === null`.
   *
   * @param limit - Max rows.
   */
  listPendingSigned(limit: number): Promise<MessageRow[]>;

  /**
   * Drop the stored kind:1 so the worker can re-sign (still pending).
   * No-op unless `eventId` still matches `expectedEventId` and the note has
   * no child replies.
   *
   * @param id - Message id.
   * @param expectedEventId - Event id observed when the row was listed.
   */
  clearSignedEvent(id: string, expectedEventId: string | null): Promise<void>;

  /**
   * Published rows with a photo whose kind:1 content lacks the public photo URL.
   * Video rows (poster JPEG stored as `photo`) are excluded — their kind:1
   * content has `/video.`, not `/photo.`. Top-level only (`parentId` null) so
   * a reply with a photo is not re-signed (that would mint a new kind:1 id).
   * Parents that already have a child row are skipped for the same reason.
   * `sats = 0` only (zapped rows keep their event id). Pending rows are left
   * for fan-out — resetting them renews the sign lease and they never EVENT.
   * Rows at or above `MAX_PUBLISH_ATTEMPTS` (5) are excluded so a row that can
   * never satisfy a repair scan is not reset forever.
   * Oldest `createdAt` then `id` first.
   *
   * @param limit - Max rows.
   */
  listSignedMissingPhoto(limit: number): Promise<MessageRow[]>;

  /**
   * Published rows with a video whose kind:1 content lacks the public video URL.
   * Top-level only (`parentId` null) so a reply with a video is not re-signed.
   * Parents that already have a child row are skipped for the same reason.
   * `sats = 0` only (zapped rows keep their event id). Pending rows are left
   * for fan-out — resetting them renews the sign lease and they never EVENT.
   * Rows at or above `MAX_PUBLISH_ATTEMPTS` (5) are excluded so a row that can
   * never satisfy a repair scan is not reset forever.
   * Oldest `createdAt` then `id` first.
   *
   * @param limit - Max rows.
   */
  listSignedMissingVideo(limit: number): Promise<MessageRow[]>;

  /**
   * Published rows whose kind:1 content lacks a `#21gifts` or `#bitcoin` token
   * (case-insensitive; next character must not be `[A-Za-z0-9_]`, so
   * `#bitcoiners` still lacks `#bitcoin`). Top-level only (`parentId` null);
   * parents that already have a child row are skipped so NIP-10 `e` tags stay
   * valid. `sats = 0` only (zapped rows keep
   * their event id). Pending rows are left for fan-out — resetting them
   * renews the sign lease and they never EVENT. Oldest `createdAt` then `id`
   * first. Rows at or above `MAX_PUBLISH_ATTEMPTS` (5) are excluded so a row
   * that can never satisfy a repair scan is not reset forever. Includes
   * `nostrEvent === null` and non-string content. One-arg calls still select
   * bitcoin/21gifts only. When `extraHashtagsByAccountId` maps an account id
   * to extra hashtag names (without `#`), those accounts' rows are also
   * listed when content lacks that token. Optional `excludeIds` is applied
   * before the limit so profile notes cannot fill the batch.
   *
   * @param limit - Max rows.
   * @param extraHashtagsByAccountId - Optional extra Damus tokens per account.
   * @param excludeIds - Optional ids dropped before sort/limit (profile notes).
   */
  listSignedMissingHashtags(
    limit: number,
    extraHashtagsByAccountId?: ReadonlyMap<string, readonly string[]>,
    excludeIds?: ReadonlySet<string>,
  ): Promise<MessageRow[]>;

  /**
   * Clear the signed event and park the row `pending` so it is signed again.
   * No-op unless `eventId` still matches `expectedEventId`, `sats` is 0, and
   * the note has no child replies.
   * A successful reset increments `nostrAttempts` and stamps
   * `nostrFirstAttemptAt` once when it is still unset.
   *
   * @param id - Message id.
   * @param expectedEventId - Event id observed when the row was listed.
   */
  resetSignedEvent(id: string, expectedEventId: string | null): Promise<void>;

  /**
   * Replace the stored note body. Does not change sats, photos, or event ids.
   *
   * A hidden row is not living: nothing is written. In memory that is
   * `deletedAt !== null` before any mutation. Postgres puts
   * `deleted_at IS NULL` on every writing `WHERE` and on the locked CTE.
   *
   * When `SqlClient.transaction` is present, the shop pair rule runs on the
   * locked pin before the UPDATE. A null pin, or a pin `shopPlaceProblem`
   * rejects, skips the text check. A complete pin returns `shopTextProblem`
   * of the new text, and the string is returned with nothing written (the
   * empty transaction commits). Without `transaction`, Postgres does not
   * apply the pair rule. Without `edit`, both paths return the row from
   * `UPDATE … RETURNING` and do not call `getById`. With `edit`, a missing
   * or hidden id returns `undefined` and does not read the row. When that
   * id is found, Postgres reads the fresh row with `SELECT` on the same
   * transaction, or with `getById` when there is no transaction.
   *
   * @param id - Message id.
   * @param text - New body (already normalised; may be empty).
   * @param edit - When set, and the body actually changes, the history row is
   *   written in the same step. An unchanged body writes no history. A
   *   pair-rule rejection writes no history.
   * @returns The shop-place error string when the pair rule rejects (nothing
   *   written); `undefined` when no living row has that id; otherwise the
   *   row after the write.
   */
  updateText(
    id: string,
    text: string,
    edit?: MessageEditRow,
  ): Promise<MessageRow | undefined | string>;

  /**
   * Replace or clear the stored photo. Does not change text, sats, or event ids.
   * Does not recompute `content_fp` (same as `updateText`).
   *
   * @param id - Message id.
   * @param photo - Decoded photo to store, or `null` to clear.
   * @returns The updated row copy (`hasPhoto` true iff photo is non-null), or
   *   `undefined` when no row has that id.
   */
  updatePhoto(id: string, photo: ForumPhoto | null): Promise<MessageRow | undefined>;

  /**
   * Replace every still on a note. Index 0 is the primary photo; the rest are
   * extras. An empty list clears stills. Does not change text, video, sats, or
   * event ids, and does not recompute `content_fp`.
   *
   * @param id - Message id.
   * @param photos - Decoded stills, at most 10.
   * @returns The updated row copy, or `undefined` when no row has that id.
   */
  replacePhotos(id: string, photos: readonly ForumPhoto[]): Promise<MessageRow | undefined>;

  /** Persist a signed event id + JSON. Returns false on event-id collision. */
  updateSignedEvent(
    id: string,
    eventId: string,
    nostrEvent: Record<string, unknown>,
  ): Promise<boolean>;

  /** Mark space ACK (park) or published after public quorum. */
  updatePublishState(id: string, state: NostrPublishState, epoch: string | null): Promise<void>;

  /** Add validated zap sats and the matching payment-time fiat delta. */
  addSats(id: string, extraSats: number, delta: FiatAmounts | null): Promise<void>;

  /**
   * Add later receipts on a reply (`received_sats` / `received_fiat_*`).
   * Same null/zero folding as {@link MessageStore.addSats}. Does not change
   * `sats`, `fiat_*`, or `goal_funded_at`. Missing id is a no-op.
   */
  addReceivedSats(id: string, extraSats: number, delta: FiatAmounts | null): Promise<void>;

  /**
   * Sum of zap sats per 21.gifts payer of one note.
   *
   * Each receipt adds the fiat of its oldest indexed ingest line on the same
   * note, the amount fixed when it was paid. A later ingest does not replace
   * it. A missing line or a null column stays null.
   *
   * @param messageId - Forum note.
   * @returns Positive contributions. External payers without an account are omitted.
   */
  listCreditPayers(messageId: string): Promise<
    {
      accountId: string;
      sats: number;
      usd: string | null;
      chf: string | null;
      eur: string | null;
      php: string | null;
    }[]
  >;

  /**
   * Preview exact per-giver cents from stored gift-time snapshots.
   *
   * @param messageId - Credit note.
   * @param currency - Fiat goal currency.
   * @param through - Inclusive receipt boundary. A `Date` uses that timestamp;
   *   `'closed'` uses the stored `goal_closed_at` without a JavaScript timestamp
   *   round-trip; omitted means all current receipts.
   * @param includeUnassigned - Include one aggregate row for receipts without a member payer.
   * @returns One row per payer, using an empty account id for the optional unassigned aggregate.
   */
  previewCreditPayerSnapshot(
    messageId: string,
    currency: 'USD' | 'CHF' | 'EUR' | 'PHP',
    through?: Date | 'closed',
    includeUnassigned?: boolean,
  ): Promise<CreditPayerSnapshotPreview[]>;

  /**
   * Sats on this note whose zap has no 21.gifts payer account.
   * The optional `'closed'` boundary uses the note's goal-close time; omission has no boundary.
   *
   * @param messageId - Forum note.
   * @param includeAfterFunding - Include receipts after the natural funding boundary.
   * @param through - Inclusive receipt boundary. `'closed'` uses the stored
   *   `goal_closed_at` without a JavaScript timestamp round-trip; omitted
   *   means no close boundary.
   * @returns Those sats. They are not part of the repayment plan.
   */
  sumUnassignedCreditSats(
    messageId: string,
    includeAfterFunding?: boolean,
    through?: 'closed',
  ): Promise<number>;

  /**
   * Repayment shares already paid on one credit.
   *
   * @param messageId - Credit note.
   * @returns One row per paid giver-day.
   */
  listRepayments(
    messageId: string,
  ): Promise<{ dayIndex: number; recipientAccountId: string; dueSats: number; paidAt: Date }[]>;

  /**
   * Grant and repayment movements that touch this account's loan balances.
   *
   * Grants: identified payer receipts on `goalRepayable` notes that count
   * toward the credit plan. Each grant carries the oldest indexed ingest line
   * of that receipt on the same note, the amount fixed when it was paid, or
   * `null` when that ingest or column is missing. A later ingest does not
   * replace it. Repayments: paid shares with no freeze, and `null` fiat.
   * Caller sorts. Returns caller-owned `Date` copies.
   *
   * @param accountId - Account whose owed/credit sides are collected.
   * @returns One row per movement (both flags may be true on one row).
   */
  listLoanLedger(accountId: string): Promise<LoanLedgerMovement[]>;

  /**
   * Record one paid legacy full share under the message lock. A repeat, or
   * a share that already has canonical part rows, is a no-op.
   *
   * @param row - Share that a zap just settled.
   */
  markRepaymentPaid(row: {
    messageId: string;
    dayIndex: number;
    recipientAccountId: string;
    dueSats: number;
    paidAt: Date;
  }): Promise<void>;

  /**
   * Paid parts of one credit's repayment shares. A part-based share remains
   * exclusively in this store even after its full remainder is settled.
   *
   * @param messageId - Credit note.
   * @returns One row per settled part, in day, giver, and part order.
   */
  listRepaymentParts(messageId: string): Promise<RepaymentPartRow[]>;

  /**
   * Serialize work for accounts before taking any message or row lock. Account
   * ids are de-duplicated and sorted. Postgres holds transaction-scoped
   * advisory locks in a namespace disjoint from message locks; memory queues
   * callbacks on the same canonical ids. The callback must use the supplied
   * locked store.
   *
   * @param accountIds - Accounts whose identities must remain live and stable.
   * @param run - Work performed while every account lock is held.
   * @returns The callback result.
   */
  withAccountLocks<T>(
    accountIds: readonly string[],
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T>;

  /**
   * Serialize close, gift mint, repayment reservation, and settlement for one message.
   * Postgres holds a transaction-scoped advisory lock; memory queues callbacks
   * on the stable message id. Valid UUIDs are lowercased in both lock keys. The
   * callback must use the supplied locked store.
   *
   * @param messageId - Forum message id.
   * @param run - Work performed while the message lock is held.
   * @returns The callback result.
   */
  withMessageLock<T>(messageId: string, run: (store: MessageStore) => Promise<T>): Promise<T>;

  /**
   * Backward-compatible repayment lock that uses the common per-message lock.
   *
   * @param messageId - Credit note.
   * @param dayIndex - Zero-based repayment day (not part of the lock key).
   * @param recipientAccountId - Giver receiving the share (not part of the lock key).
   * @param run - Work performed while the message lock is held.
   * @returns The callback result.
   */
  withRepaymentLock<T>(
    messageId: string,
    dayIndex: number,
    recipientAccountId: string,
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T>;

  /**
   * Record one settled part. A repeat is idempotent only when its units and
   * sats exactly match the immutable stored part. A settled part is never
   * stored above the locked share remainder, and a call for the exact
   * remainder stores exactly that part. No legacy full-share row is written
   * for a part-based share.
   *
   * @param row - Part that a zap or Spark transfer just settled.
   * @returns The stored part, or `undefined` on an immutable-field conflict or
   *   when its units exceed the remainder.
   */
  markRepaymentPartPaid(
    row: RepaymentPartRow & { paidAt: Date; shareUnits: bigint },
  ): Promise<RepaymentPartRow | undefined>;

  /**
   * Whether a repayment invoice payment hash is claimed without its exact
   * settlement row. Legacy identity is message, recipient, and day; part
   * identity additionally includes part index, units, and sats.
   *
   * @param paymentHash - Invoice payment hash, or null when no hash was stored.
   * @param identity - Exact settlement identity described by the invoice.
   * @returns True only for a present claim with no exact settlement row.
   */
  isClaimOnlyRepaymentInvoice(
    paymentHash: string | null,
    identity: RepaymentInvoiceIdentity,
  ): Promise<boolean>;

  /**
   * Claim a payment hash and expose its repayment row under the same message lock.
   *
   * @param paymentHash - Lowercase or mixed-case BOLT11 payment hash.
   * @param receiptEventId - Receipt that owns the claim.
   * @param claimedAt - Claim timestamp.
   * @param settlement - Legacy or part repayment to store.
   * @param requireExactPartSats - True for a BTC part settlement.
   * @returns `false` when another receipt owns the hash or the repayment row
   *   conflicts, including a BTC part whose sats differ from its units; a
   *   failed row write removes only a claim inserted by this call. An existing
   *   claim owned by this receipt still verifies or creates its settlement row;
   *   fallback verification requires the same exact invoice identity.
   */
  settleRepaymentPayment(
    paymentHash: string,
    receiptEventId: string,
    claimedAt: Date,
    settlement: RepaymentSettlement,
    requireExactPartSats?: boolean,
  ): Promise<boolean>;

  /**
   * Already-locked form of {@link MessageStore.settleRepaymentPayment}.
   * Call only from the matching `withMessageLock` callback.
   */
  settleRepaymentPaymentLocked(
    paymentHash: string,
    receiptEventId: string,
    claimedAt: Date,
    settlement: RepaymentSettlement,
    requireExactPartSats?: boolean,
  ): Promise<boolean>;

  /**
   * End collecting on a live repayable ask. The first call sets
   * `goal_closed_at` and, when the ask has not filled, also `goal_funded_at`;
   * an early fiat close also freezes per-giver collected cents and marks
   * `goal_debt_frozen`. Later calls change nothing and return stored values.
   *
   * @param messageId - Credit note.
   * @param at - Close instant for deterministic stores; Postgres chooses
   *   `clock_timestamp()` inside the locked transaction.
   * @param alreadyLocked - True only from a `withMessageLock` callback.
   * @returns The stored timestamps, or `undefined` when no repayable row has that id.
   */
  closeCredit(
    messageId: string,
    at: Date,
    alreadyLocked?: boolean,
  ): Promise<{ fundedAt: Date; closedAt: Date } | undefined>;

  /**
   * Claim a lowercase payment hash for one receipt, preserving the claim
   * independently of forum-message deletion.
   *
   * @param paymentHash - BOLT11 payment hash; stored lowercase.
   * @param receiptEventId - Kind:9735 or synthetic receipt event id.
   * @param at - Claim creation time.
   * @returns `true` when inserted or already owned by `receiptEventId`; `false`
   *   when another receipt event id owns the hash.
   * @throws Propagates persistence failures.
   */
  claimZapPayment(paymentHash: string, receiptEventId: string, at: Date): Promise<boolean>;

  /**
   * Receipt event id that owns a payment hash claim, without claiming it.
   *
   * @param paymentHash - BOLT11 payment hash (any case).
   * @returns The owning receipt event id, or `undefined` when the hash is unclaimed.
   * @throws Propagates persistence failures.
   */
  zapPaymentReceiptId(paymentHash: string): Promise<string | undefined>;

  /**
   * Persist a zap receipt once and credit the message. A reply folds into
   * `received_*`; a top-level note folds into `sats` / `fiat_*` /
   * `goal_funded_at`. Join is `message_id`, never `gift_reply_id`.
   * Both adapters forget the receipt id when {@link MessageStore.deleteById}
   * removes that message, so the same event id may be recorded again.
   *
   * @param receiptEventId - Kind:9735 event id (unique while held).
   * @param messageId - Forum row to credit.
   * @param sats - Whole sats to add.
   * @param alreadyLocked - True only from a `withMessageLock` callback.
   * @param settlement - Payer and indexed fiat persisted with the receipt.
   * @returns `true` when the receipt was new and sats were added; `false` on
   *   duplicate receipt id (no second add).
   */
  recordZapReceipt(
    receiptEventId: string,
    messageId: string,
    sats: number,
    delta: FiatAmounts | null,
    alreadyLocked?: boolean,
    settlement?: ZapReceiptSettlement,
  ): Promise<boolean>;

  /** Append one POST /messages/:id/invoice attempt (success or failure). */
  recordInvoiceAttempt(row: MessageInvoiceAttempt): Promise<void>;

  /**
   * Claimed hearts per message, plus whether `viewerAccountId` sent at
   * least one of them. Each paid heart counts once, whatever its amount.
   *
   * A heart counts only when the invoice is a heart, `result` is `ok`, the
   * payment hash is set, and that lowercase hash is claimed in
   * `nostr_zap_payment`. An empty `messageIds` list returns an empty map
   * without a query. Ids with no matching heart are omitted.
   *
   * @param messageIds - Forum message ids to count.
   * @param viewerAccountId - Session account id, or `null` when unsigned.
   * @returns Per-id `{ heartCount, hearted }`. Missing ids have no entry.
   */
  heartStats(
    messageIds: readonly string[],
    viewerAccountId: string | null,
  ): Promise<Map<string, { heartCount: number; hearted: boolean }>>;

  /**
   * Claimed hearts on one message, newest first, with the payer's current
   * display identity and the exact sat amount of each heart invoice.
   *
   * A heart counts only when the invoice is a heart, `result` is `ok`, the
   * payment hash is set, and that lowercase hash is claimed in
   * `nostr_zap_payment`. An account that no longer exists keeps an entry with
   * `name: null` and no `username` or `role`. Capped at 200.
   *
   * @param messageId - Forum message id.
   * @returns Heart senders, newest `createdAt` then id first.
   */
  heartSenders(messageId: string): Promise<HeartSender[]>;

  /** Newest invoice attempts first, capped at `limit`. */
  listInvoiceAttempts(limit: number): Promise<MessageInvoiceAttempt[]>;

  /**
   * Newest successful invoice attempts created at or after since, capped at limit.
   * Same sort as listInvoiceAttempts: createdAt descending, then id descending.
   *
   * @param since - Inclusive lower bound on createdAt.
   * @param limit - Maximum rows.
   * @returns Matching attempts (caller-owned copies).
   */
  listRecentOkInvoiceAttempts(since: Date, limit: number): Promise<MessageInvoiceAttempt[]>;

  /**
   * Invoice attempts for one payer, newest-first, **no debug cap**.
   * Same sort as {@link MessageStore.listInvoiceAttempts}
   * (`createdAt` DESC, `id` DESC).
   *
   * @param payerAccountId - Payer account id.
   * @returns Every matching attempt (caller-owned copies).
   */
  listInvoiceAttemptsForPayer(payerAccountId: string): Promise<MessageInvoiceAttempt[]>;

  /**
   * Invoice attempts for one message, newest-first, **no debug cap**.
   * Same sort as {@link MessageStore.listInvoiceAttempts}
   * (`createdAt` DESC, `id` DESC).
   *
   * @param messageId - Forum message id.
   * @returns Every matching attempt (caller-owned copies).
   */
  listInvoiceAttemptsForMessage(messageId: string): Promise<MessageInvoiceAttempt[]>;

  /** Append one kind:9735 ingest decision (indexed or rejected). */
  recordZapIngest(row: ZapIngestRow): Promise<void>;

  /** Newest zap ingest rows first, capped at `limit`. */
  listZapIngests(limit: number): Promise<ZapIngestRow[]>;

  /**
   * Extra still metadata (no photo bytes), newest parent first, capped at
   * `limit`. Operator dump.
   *
   * @param limit - Maximum rows.
   * @returns `{ messageId, idx, photoContentType, bytes, photoTakenAt }` lengths.
   */
  listExtraPhotoMeta?(limit: number): Promise<
    Array<{
      messageId: string;
      idx: number;
      photoContentType: string;
      bytes: number;
      photoTakenAt: string | null;
    }>
  >;

  /**
   * Zap receipts by `eventId` descending, capped at `limit`. Operator dump.
   * `nostr_zap_receipt` has no `created_at`; dump order is the event id.
   *
   * @param limit - Maximum rows.
   * @returns Receipt JSON rows.
   */
  listZapReceipts?(limit: number): Promise<ZapReceiptDumpRow[]>;

  /**
   * Zap payment-hash tombstones newest-first, capped at `limit`.
   *
   * @param limit - Maximum rows.
   * @returns Payment JSON rows.
   */
  listZapPayments?(
    limit: number,
  ): Promise<Array<{ paymentHash: string; receiptEventId: string; createdAt: string }>>;

  /**
   * Indexed kind:9735 ingests, newest-first, **no debug cap**.
   * Same sort as {@link MessageStore.listZapIngests}.
   *
   * @returns Every row with `outcome === 'indexed'` (caller-owned copies).
   */
  listIndexedZapIngests(): Promise<ZapIngestRow[]>;

  /**
   * Newest indexed receipt frames that have no payer attribution yet, ordered
   * by ingest creation time then receipt event id descending.
   *
   * @param limit - Maximum rows to return.
   * @param before - Optional strict keyset cursor. Only rows ordered after this
   *   immutable ingest creation time and receipt event id pair are returned.
   *   This avoids skips or repeats when attribution changes between pages,
   *   unlike an `OFFSET` over the changing unattributed result set.
   * @returns Receipt/frame pairs newest-first.
   */
  listUnattributedIndexedReceipts(
    limit: number,
    before?: { createdAt: Date; eventId: string },
  ): Promise<UnattributedIndexedReceipt[]>;

  /**
   * Every forum row this account authored, including hidden notes
   * (`deletedAt` set) and replies. Newest-first (`createdAt` DESC, `id`
   * DESC). **No debug cap.**
   *
   * @param accountId - Author account id.
   * @returns Matching row copies (caller-owned).
   */
  listAuthoredMessages(accountId: string): Promise<MessageRow[]>;

  /**
   * Live top-level repayable notes that have a term, a funded time, and an
   * author account. A plan that is already fully paid is included. No cap.
   *
   * @returns Matching row copies (caller-owned).
   */
  listFundedCredits(): Promise<MessageRow[]>;

  /**
   * Newest `result === 'ok'` invoice with this payment hash, or `undefined`.
   *
   * @param paymentHash - BOLT11 payment hash (hex).
   */
  findOkInvoiceByPaymentHash(paymentHash: string): Promise<MessageInvoiceAttempt | undefined>;

  /**
   * Newest successful invoice for one note and description.
   *
   * @param messageId - Forum note.
   * @param description - Stored invoice description.
   * @returns That attempt, or `undefined`.
   */
  findOkInvoiceByDescription(
    messageId: string,
    description: string,
  ): Promise<MessageInvoiceAttempt | undefined>;

  /**
   * Newest `result === 'ok'` invoice with this BOLT11 `pr`, or `undefined`.
   *
   * @param pr - BOLT11 payment request.
   */
  findOkInvoiceByPr(pr: string): Promise<MessageInvoiceAttempt | undefined>;

  /**
   * NIP-57 `e`-tag event ids from successful private-conversation invoices,
   * each paired with the predetermined conversation message id. Missing,
   * malformed, and empty tags are omitted. Only ok invoices with a non-null
   * conversation id and a non-null conversation message id. Adapters may
   * pre-filter invoices whose conversation message already exists; callers
   * must still re-check. Event ids may repeat (the `e` tag is the recipient's
   * profile note, shared by every invoice to that recipient): callers dedupe.
   *
   * @returns `{ eventId, conversationMessageId }` pairs for open PN invoices.
   */
  listOpenConversationZapEventIds(): Promise<
    ReadonlyArray<{ eventId: string; conversationMessageId: string }>
  >;

  /**
   * Atomically attach a verified external payer request to a receipt.
   *
   * @param receiptEventId - Receipt to attribute.
   * @param attribution - External pubkey, unique request id, and comment.
   * @returns `false` when the receipt is missing, already holds a different
   *   request id, or another receipt holds the request id; otherwise `true`.
   */
  attributeZapReceipt(
    receiptEventId: string,
    attribution: { payerPubkey: string; zapRequestId: string; comment: string },
  ): Promise<boolean>;

  /**
   * Record permanent external-zapper visibility entitlement, first write wins.
   *
   * @param pubkey - External author pubkey (stored lower-case).
   * @param receiptEventId - Kind:9735 event id that first proved the zap.
   * @param at - Time of the first recording.
   * @returns Resolves once the row exists; an existing row is left unchanged.
   */
  recordZapper(pubkey: string, receiptEventId: string, at: Date): Promise<void>;

  /**
   * List all entitled external pubkeys.
   *
   * @returns Lower-case pubkeys of every recorded external zapper.
   */
  listZapperPubkeys(): Promise<string[]>;

  /**
   * Whether one external pubkey is a recorded zapper (has the read-visibility entitlement).
   *
   * @param pubkey - External author pubkey, compared case-insensitively.
   * @returns `true` when a zapper entitlement row exists for that pubkey.
   */
  isZapperPubkey(pubkey: string): Promise<boolean>;

  /**
   * List newest external-zapper entitlement rows for operator debug.
   *
   * @param limit - Maximum number of rows.
   * @returns Rows newest first, ties broken by pubkey descending.
   */
  listZappers(limit: number): Promise<NostrZapperRow[]>;

  /**
   * Atomically record a staff block for an external pubkey and soft-hide every
   * live null-account row authored by that pubkey. The block is stored in
   * lower-case and remains first-write-wins, while author matching is
   * case-insensitive.
   *
   * @param pubkey - External author pubkey to block and match case-insensitively.
   * @param at - Shared block and hide timestamp for every affected row.
   * @param byAccountId - Staff account that created the block and hid the rows.
   * @param messageId - Message whose deletion caused the block.
   * @returns Number of previously-live rows newly hidden by the cascade. A row
   *   hidden by an earlier `markDeleted` call is not included.
   */
  blockPubkeyAndHideRows(
    pubkey: string,
    at: Date,
    byAccountId: string,
    messageId: string,
  ): Promise<number>;

  /**
   * Remove the block whose own `message_id` equals one restored message. This
   * succeeds only when `messageId` is the row whose hide created the block,
   * not another row hidden by that block's external-author cascade. Restoring
   * such a cascaded row through `markUndeleted` makes that row live but leaves
   * the block in place because its id does not match.
   *
   * @param messageId - Restored message id.
   * @returns `true` when a block was removed.
   */
  unblockPubkeyByMessage(messageId: string): Promise<boolean>;

  /**
   * Whether one external pubkey is currently blocked.
   *
   * @param pubkey - External author pubkey, compared case-insensitively.
   * @returns `true` when a block row exists for that pubkey.
   */
  isPubkeyBlocked(pubkey: string): Promise<boolean>;

  /**
   * List every blocked external pubkey.
   *
   * @returns Lower-case pubkeys of every block row.
   */
  listBlockedPubkeys(): Promise<string[]>;

  /**
   * List newest external-pubkey block rows for operator debug.
   *
   * @param limit - Maximum number of rows.
   * @returns Rows newest first, ties broken by pubkey descending.
   */
  listBlockedPubkeyRows(limit: number): Promise<NostrBlockedPubkeyRow[]>;

  /**
   * Patch payer / gift-reply id / comment on a stored zap receipt in one
   * update. Missing receipts are a no-op. Omitted patch fields are left unchanged.
   *
   * @param receiptEventId - Kind:9735 event id.
   * @param patch - Optional payer, gift-reply id, and comment.
   */
  updateZapReceiptGift(receiptEventId: string, patch: ZapReceiptGiftPatch): Promise<void>;

  /**
   * One stored zap receipt, or `undefined` when missing.
   *
   * @param receiptEventId - Kind:9735 event id.
   */
  getZapReceiptGift(receiptEventId: string): Promise<ZapReceiptGiftState | undefined>;

  /**
   * Receipts with a known payer and no gift reply yet (retry queue).
   *
   * @param limit - Max rows.
   */
  listZapReceiptsAwaitingGiftReply(limit: number): Promise<ZapReceiptGiftRow[]>;
}

/** Patch fields for {@link MessageStore.updateZapReceiptGift}. */
export type ZapReceiptGiftPatch = {
  /** 21.gifts payer account id; null dequeues it from listZapReceiptsAwaitingGiftReply. */
  payerAccountId?: string | null;
  /** External payer pubkey; null dequeues it from listZapReceiptsAwaitingGiftReply. */
  payerPubkey?: string | null;
  /** Gift-reply message id, or null to clear the stored link. */
  giftReplyId?: string | null;
  /** Normalised zap comment to reuse on retry. */
  comment?: string;
};

/** Failure of the indexed ingest row within an atomic receipt write. */
export class ZapIngestRecordError extends Error {
  /**
   * @param error - Underlying failure from recording the indexed ingest row.
   */
  constructor(error: unknown) {
    super(String(error).replace(/^Error: /, ''));
    this.name = 'ZapIngestRecordError';
  }
}

/** Receipt metadata that must become visible with its credit. */
export type ZapReceiptSettlement = {
  /** Known 21.gifts payer account. */
  payerAccountId?: string;
  /** Normalised payer comment used by the later gift-reply write. */
  comment?: string;
  /** Keep this attributed receipt out of the gift-reply retry queue. */
  suppressGiftReply?: boolean;
} & (
  | { ingest?: undefined; recordIngest?: undefined }
  | {
      /** Indexed per-receipt fiat snapshot. */
      ingest: ZapIngestRow;
      /** In-memory write bound to the caller's store adapter. PostgreSQL writes in SQL. */
      recordIngest: (row: ZapIngestRow) => Promise<void>;
    }
);

/** Stored zap receipt including gift-reply link state. */
export interface ZapReceiptGiftState {
  /** Kind:9735 event id. */
  receiptEventId: string;
  /** Parent forum note id. */
  messageId: string;
  /** Whole sats credited on the parent. */
  sats: number;
  /** 21.gifts payer account id, or null when unresolved / abandoned. */
  payerAccountId: string | null;
  /** External payer pubkey, or null. */
  payerPubkey: string | null;
  /** Verified kind:9734 id, or null. */
  zapRequestId: string | null;
  /** Gift-reply message id, or null when not inserted yet. */
  giftReplyId: string | null;
  /** Normalised zap comment to reuse on retry. */
  comment: string;
}

/** Indexed zap receipt that still needs a forum gift-reply row. */
export interface ZapReceiptGiftRow {
  /** Kind:9735 event id. */
  receiptEventId: string;
  /** Parent forum note id. */
  messageId: string;
  /** Whole sats credited on the parent. */
  sats: number;
  /** 21.gifts payer account id. */
  payerAccountId: string | null;
  /** External payer pubkey, or null. */
  payerPubkey: string | null;
  /** Verified kind:9734 id, or null. */
  zapRequestId: string | null;
  /** Receipt event time when available from the indexed frame. */
  receiptCreatedAt: Date | null;
  /** Normalised zap comment to reuse on retry. */
  comment: string;
}

/** Operator dump of one `nostr_zap_receipt` row. */
export interface ZapReceiptDumpRow {
  /** Kind:9735 event id. */
  eventId: string;
  /** Credited forum note id. */
  messageId: string;
  /** Whole sats. */
  sats: number;
  /** 21.gifts payer account id, or `null`. */
  payerAccountId: string | null;
  /** External payer pubkey, or `null`. */
  payerPubkey: string | null;
  /** Zap-request event id, or `null`. */
  zapRequestId: string | null;
  /** Gift-reply message id, or `null`. */
  giftReplyId: string | null;
  /** Normalised zap comment. */
  comment: string;
}

/** External pubkey entitled by its first verified zap. */
export interface NostrZapperRow {
  /** Lowercase external pubkey. */
  pubkey: string;
  /** Receipt that first established entitlement. */
  receiptEventId: string;
  /** Entitlement creation time. */
  createdAt: Date;
}

/** Staff block for one external pubkey. */
export interface NostrBlockedPubkeyRow {
  /** Lowercase external pubkey. */
  pubkey: string;
  /** Block creation time. */
  blockedAt: Date;
  /** Staff account that created the block. */
  blockedBy: string;
  /** External message whose deletion created the block. */
  messageId: string;
}

/** Indexed receipt and its stored frame awaiting payer attribution. */
export interface UnattributedIndexedReceipt {
  /** Receipt event id. */
  receiptEventId: string;
  /** Credited forum message id. */
  messageId: string;
  /** Credited whole sats. */
  sats: number;
  /** Time the indexed frame was persisted. */
  createdAt: Date;
  /** Stored kind:9735 event frame. */
  receipt: Record<string, unknown>;
}

/**
 * Outcome of one invoice attempt after auth. `replaced_bill_unpaid` is no
 * attempt: the repayment routes store it when an expired repayment bill for a
 * wallet its giver has replaced is known to be unpaid, so that it is not asked
 * about again.
 */
export type MessageInvoiceResult =
  | 'ok'
  | 'replaced_bill_unpaid'
  | 'noZap'
  | 'not_zap'
  | 'unreachable'
  | 'no_event'
  | 'no_author'
  | 'no_key'
  | 'sign_failed'
  | 'rate_limited'
  | 'bad_body'
  | 'not_found'
  | 'credit_closed'
  | 'self_heart'
  | 'self_reply'
  | 'heart_unavailable'
  | 'spot_unavailable';

/** One persisted invoice attempt for operator debug. */
export interface MessageInvoiceAttempt {
  id: string;
  createdAt: Date;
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
  /** Raw LNURL callback JSON when the HTTP body was JSON; else null. Never nsec. */
  lnurlResponse: Record<string, unknown> | null;
  /** Private conversation receiving the paid message; null/omitted for forum invoices. */
  conversationId?: string | null;
  /** Predetermined private-message row id; null/omitted for forum invoices. */
  conversationMessageId?: string | null;
  /**
   * True when the invoice carries a settlement snapshot: the four amounts the
   * payer sent and, on a forum invoice, the server bounded by a fresh spot
   * quote; or, on a gift without amounts to a fiat credit that is still
   * collecting, the server's own spot value of the sats. A forum attempt
   * refused before or by that check (invalid text, above the spot, no amount
   * in the credit currency, no usable spot) keeps the sent amounts with
   * `false`; it mints nothing. A later refusal (e.g. `not_found`, `no_author`)
   * keeps the checked amounts as they were, `true`, and also mints nothing:
   * only `ok` rows settle.
   * A pinned snapshot is stored as-is, including nulls, and is not replaced by a later spot.
   */
  fiatPinned?: boolean;
  /**
   * True only when the server checked or priced the pinned amounts at mint:
   * a forum invoice that passed the spot check, or that the server pinned at
   * the spot itself (`fiat_spot_checked`). False or omitted when it did not:
   * every conversation invoice, every unpinned row, and every row written
   * before the column existed (stored as NULL, without a backfill: the spot
   * check and this column reach production in the same release, so a row a
   * develop environment checked before the column existed is unchecked too).
   * On a fiat credit that is still
   * collecting, a pinned invoice without this flag is not counted toward the
   * goal (`fiat_unchecked`); its amounts are kept and never priced again.
   */
  fiatSpotChecked?: boolean;
  amountUsd?: string | null;
  amountChf?: string | null;
  amountEur?: string | null;
  amountPhp?: string | null;
  /** True when this invoice is a heart tip, not a living-room zap. */
  heart?: boolean;
}

/** One settled part of a giver-day repayment share. */
export interface RepaymentPartRow {
  /** Credit note. */
  messageId: string;
  /** Zero-based day in the term. */
  dayIndex: number;
  /** Giver being paid. */
  recipientAccountId: string;
  /** Zero-based part number within the giver-day. */
  partIndex: number;
  /** Part size in sats (BTC) or cents (fiat). */
  units: bigint;
  /** Sats actually settled for this part (equals `units` on a BTC loan). */
  sats: number;
  /** When the part settled. */
  paidAt?: Date;
}

/** Exact gift-time fiat units collected from one credit payer group. */
interface CreditPayerSnapshotPreview {
  /** Giver account id, or empty for an included unassigned aggregate. */
  accountId: string;
  /** Sats contributed by that giver before the preview boundary. */
  sats: number;
  /** Stored goal-currency cents; gifts without that snapshot contribute zero. */
  units: bigint;
}

/** Raw canonical payer totals selected from the oldest indexed ingest per receipt. */
interface CreditPayerQueryRow {
  account_id: string | null;
  sats: string | number;
  usd: string | null;
  chf: string | null;
  eur: string | null;
  php: string | null;
  debt_frozen: boolean | string;
  goal_currency: string | null;
  snapshot_currency: string | null;
  snapshot_units: string | number | null;
}

/** A repayment row written together with its payment-hash claim. */
export type RepaymentSettlement =
  | {
      /** Legacy whole-share settlement. */
      kind: 'legacy';
      messageId: string;
      dayIndex: number;
      recipientAccountId: string;
      dueSats: number;
      paidAt: Date;
    }
  | {
      /** Canonical part settlement. */
      kind: 'part';
      messageId: string;
      dayIndex: number;
      recipientAccountId: string;
      partIndex: number;
      units: bigint;
      sats: number;
      shareUnits: bigint;
      paidAt: Date;
    };

/** Exact settlement identity described by one repayment invoice. */
type RepaymentInvoiceIdentity =
  | {
      kind: 'legacy';
      messageId: string;
      dayIndex: number;
      recipientAccountId: string;
    }
  | {
      kind: 'part';
      messageId: string;
      dayIndex: number;
      recipientAccountId: string;
      partIndex: number;
      units: bigint;
      sats: number;
    };

/** Drop write-only settlement fields to compare one invoice with stored rows. */
function repaymentInvoiceIdentity(settlement: RepaymentSettlement): RepaymentInvoiceIdentity {
  return settlement.kind === 'legacy'
    ? {
        kind: 'legacy',
        messageId: settlement.messageId,
        dayIndex: settlement.dayIndex,
        recipientAccountId: settlement.recipientAccountId,
      }
    : {
        kind: 'part',
        messageId: settlement.messageId,
        dayIndex: settlement.dayIndex,
        recipientAccountId: settlement.recipientAccountId,
        partIndex: settlement.partIndex,
        units: settlement.units,
        sats: settlement.sats,
      };
}

/** One paid heart shown in the reactions view of a forum note. */
export interface HeartSender {
  /** Payer account id. */
  accountId: string;
  /** Current display name, or `null` when the account no longer exists. */
  name: string | null;
  /** Current username when set. */
  username?: string | null;
  /** Current role when the account exists. */
  role?: AccountRole;
  /** Exact whole-sat amount of this heart invoice. */
  sats: number;
  /** Frozen invoice fiat amount in USD, or `null` when the column is null. */
  amountUsd: string | null;
  /** Frozen invoice fiat amount in CHF, or `null` when the column is null. */
  amountChf: string | null;
  /** Frozen invoice fiat amount in EUR, or `null` when the column is null. */
  amountEur: string | null;
  /** Frozen invoice fiat amount in PHP, or `null` when the column is null. */
  amountPhp: string | null;
  /** Invoice creation time. */
  createdAt: Date;
}

/** One persisted kind:9735 ingest decision for operator debug. */
export interface ZapIngestRow {
  id: string;
  createdAt: Date;
  receiptId: string;
  noteEventId: string | null;
  messageId: string | null;
  outcome: 'indexed' | 'rejected';
  reason: string | null;
  amountSats: number | null;
  amountUsd?: string | null;
  amountChf?: string | null;
  amountEur?: string | null;
  amountPhp?: string | null;
  receiptPubkey: string | null;
  receipt: Record<string, unknown>;
}

/**
 * Idempotent SQL for forum messages and their payment records.
 *
 * Includes the no-foreign-key payment-claim tombstone and the boot-time unwrap
 * of `nostr_event` values stored as JSONB string scalars.
 * `docs/schema/message.sql` mirrors the DDL and documents the repair; the
 * `DO $unwrap$` block lives only in this array.
 */
export const MESSAGE_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS message (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES account (id),
  name text NOT NULL,
  text text NOT NULL,
  photo bytea,
  photo_content_type text,
  photo_taken_at text,
  created_at timestamptz NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS message_created_at_idx ON message (created_at DESC, id DESC)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS photo bytea`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS photo_content_type text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS event_id text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_publish_state text NOT NULL DEFAULT 'pending'`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS sats bigint NOT NULL DEFAULT 0`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_usd numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_chf numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_eur numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_php numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_event jsonb`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS claimed_until timestamptz`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_first_attempt_at timestamptz`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_publish_epoch text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_attempts integer NOT NULL DEFAULT 0`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS video_content_type text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS message_event_id_uidx ON message (event_id) WHERE event_id IS NOT NULL`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS parent_id uuid REFERENCES message (id)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS author_pubkey text`,
  `ALTER TABLE message ALTER COLUMN account_id DROP NOT NULL`,
  `CREATE INDEX IF NOT EXISTS message_parent_id_idx ON message (parent_id, created_at ASC, id ASC)`,
  `CREATE TABLE IF NOT EXISTS nostr_zap_receipt (
  event_id text PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES message (id),
  sats bigint NOT NULL
)`,
  `ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS payer_account_id uuid`,
  `ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS payer_pubkey text`,
  `ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS zap_request_id text`,
  `ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS gift_reply_id uuid REFERENCES message (id)`,
  `ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS comment text NOT NULL DEFAULT ''`,
  `ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS recorded_at timestamptz`,
  `CREATE UNIQUE INDEX IF NOT EXISTS nostr_zap_receipt_request_uidx ON nostr_zap_receipt (zap_request_id) WHERE zap_request_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS nostr_zap_receipt_gift_reply_id_uidx ON nostr_zap_receipt (gift_reply_id) WHERE gift_reply_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS nostr_zapper (
  pubkey text PRIMARY KEY,
  receipt_event_id text NOT NULL,
  created_at timestamptz NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS nostr_blocked_pubkey (
  pubkey text PRIMARY KEY,
  blocked_at timestamptz NOT NULL,
  blocked_by uuid NOT NULL,
  message_id uuid NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS nostr_zap_payment (
  payment_hash text PRIMARY KEY,
  receipt_event_id text NOT NULL,
  created_at timestamptz NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS message_invoice (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL,
  message_id uuid NOT NULL,
  payer_account_id uuid NOT NULL,
  author_account_id uuid NOT NULL,
  amount_sats bigint NOT NULL,
  lightning_address text,
  zap_request jsonb,
  result text NOT NULL,
  http_status integer NOT NULL,
  pr text,
  payment_hash text,
  description text,
  description_hash text,
  is_nip57_invoice boolean NOT NULL DEFAULT false
)`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS lnurl_response jsonb`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS conversation_id uuid`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS conversation_message_id uuid`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_pinned boolean NOT NULL DEFAULT false`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_usd numeric(20, 2)`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_chf numeric(20, 2)`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_eur numeric(20, 2)`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_php numeric(20, 2)`,
  // NULL on rows written before the column: their pinned amounts count as
  // unchecked. No backfill: the spot check ships with this column, so no
  // production row before it was checked, and no cut-off fits every environment.
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_spot_checked boolean`,
  `CREATE INDEX IF NOT EXISTS message_invoice_created_at_idx
  ON message_invoice (created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS message_invoice_message_id_idx
  ON message_invoice (message_id, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS message_invoice_repayment_part_description_uidx
  ON message_invoice (message_id, description)
  WHERE result = 'ok' AND description LIKE 'repayp:%'`,
  `CREATE TABLE IF NOT EXISTS nostr_zap_ingest (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL,
  receipt_id text NOT NULL,
  note_event_id text,
  message_id uuid,
  outcome text NOT NULL,
  reason text,
  amount_sats bigint,
  receipt_pubkey text,
  receipt jsonb NOT NULL
  )`,
  `ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_usd numeric(20, 2)`,
  `ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_chf numeric(20, 2)`,
  `ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_eur numeric(20, 2)`,
  `ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_php numeric(20, 2)`,
  `CREATE INDEX IF NOT EXISTS nostr_zap_ingest_receipt_id_idx
  ON nostr_zap_ingest (receipt_id)`,
  `CREATE INDEX IF NOT EXISTS nostr_zap_ingest_created_at_idx
  ON nostr_zap_ingest (created_at DESC, id DESC)`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_profile_message_id_fkey`,
  `ALTER TABLE account ADD CONSTRAINT account_profile_message_id_fkey
  FOREIGN KEY (profile_message_id) REFERENCES message (id) ON DELETE SET NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS account_profile_message_uidx
  ON account (profile_message_id) WHERE profile_message_id IS NOT NULL`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS deleted_at timestamptz`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS deleted_by uuid`,
  `CREATE INDEX IF NOT EXISTS message_nostr_event_unrepaired_idx
  ON message (id)
  WHERE nostr_event IS NOT NULL AND jsonb_typeof(nostr_event) = 'string'`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS content_fp text`,
  `CREATE EXTENSION IF NOT EXISTS pgcrypto`,
  // A photo row can still have a null fingerprint after the indexes exist
  // (`updatePhoto` does not recompute it). Filling that null while the
  // unique indexes are present aborts boot before duplicate salting.
  `DROP INDEX IF EXISTS message_live_top_content_fp_uidx`,
  `DROP INDEX IF EXISTS message_live_reply_content_fp_uidx`,
  `UPDATE message
SET content_fp = encode(
  digest(
    convert_to(text, 'UTF8') || decode('00', 'hex') || digest(photo, 'sha256'),
    'sha256'
  ),
  'hex'
)
WHERE photo IS NOT NULL AND content_fp IS NULL AND video_content_type IS NULL`,
  `WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (
    PARTITION BY account_id, content_fp
    ORDER BY created_at ASC, id ASC
  ) AS rn
  FROM message
  WHERE deleted_at IS NULL AND parent_id IS NULL
    AND account_id IS NOT NULL AND content_fp IS NOT NULL
)
UPDATE message
SET content_fp = content_fp || ':' || message.id::text
FROM ranked
WHERE message.id = ranked.id AND ranked.rn > 1`,
  `WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (
    PARTITION BY account_id, parent_id, content_fp
    ORDER BY created_at ASC, id ASC
  ) AS rn
  FROM message
  WHERE deleted_at IS NULL AND parent_id IS NOT NULL
    AND account_id IS NOT NULL AND content_fp IS NOT NULL
)
UPDATE message
SET content_fp = content_fp || ':' || message.id::text
FROM ranked
WHERE message.id = ranked.id AND ranked.rn > 1`,
  `CREATE UNIQUE INDEX IF NOT EXISTS message_live_top_content_fp_uidx
  ON message (account_id, content_fp)
  WHERE deleted_at IS NULL AND parent_id IS NULL
    AND account_id IS NOT NULL AND content_fp IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS message_live_reply_content_fp_uidx
  ON message (account_id, parent_id, content_fp)
  WHERE deleted_at IS NULL AND parent_id IS NOT NULL
    AND account_id IS NOT NULL AND content_fp IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS message_extra_photo (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  idx smallint NOT NULL,
  photo bytea NOT NULL,
  photo_content_type text NOT NULL,
  photo_taken_at text,
  PRIMARY KEY (message_id, idx),
  CONSTRAINT message_extra_photo_idx_range CHECK (idx >= 1 AND idx <= 9)
)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_sats bigint`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS photo_taken_at text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS video_taken_at text`,
  `ALTER TABLE message_extra_photo ADD COLUMN IF NOT EXISTS photo_taken_at text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lat double precision`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lng double precision`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_label text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS shop_account_id uuid REFERENCES account (id) ON DELETE SET NULL`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS mentions jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_currency text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_amount numeric(20, 8)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_amount_text text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_usd numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_chf numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_eur numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_php numeric(20, 2)`,
  `DO $message_goal_currency$
BEGIN
  ALTER TABLE message DROP CONSTRAINT IF EXISTS message_goal_currency_check;
  ALTER TABLE message ADD CONSTRAINT message_goal_currency_check
    CHECK (goal_currency IS NULL OR goal_currency IN ('BTC','USD','CHF','EUR','PHP'));
END
$message_goal_currency$`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_repayable boolean`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_term_days integer`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_funded_at timestamptz`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_closed_at timestamptz`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_debt_frozen boolean NOT NULL DEFAULT false`,
  // Only stamps an ask that is still collecting (goal_funded_at IS NULL). A
  // stored goal_funded_at is never rewritten, so no running plan changes its
  // start day or its set of givers (receipts up to goal_funded_at). It writes
  // no amount; each giver's units still come from payerDebtUnits on read.
  `UPDATE message
   SET goal_funded_at = now()
   WHERE goal_repayable IS TRUE
     AND goal_funded_at IS NULL
     AND ${goalReachedSql('message', null)}`,
  `UPDATE nostr_zap_receipt AS r
   SET recorded_at = COALESCE(m.goal_funded_at, now())
   FROM message AS m
   WHERE r.message_id = m.id AND r.recorded_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS message_repayment (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  day_index integer NOT NULL,
  recipient_account_id uuid NOT NULL,
  due_sats bigint NOT NULL,
  paid_at timestamptz NOT NULL,
  PRIMARY KEY (message_id, day_index, recipient_account_id)
)`,
  `CREATE TABLE IF NOT EXISTS message_repayment_part (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  day_index integer NOT NULL,
  recipient_account_id uuid NOT NULL,
  part_index integer NOT NULL,
  units bigint NOT NULL CHECK (units > 0),
  sats bigint NOT NULL CHECK (sats >= 0),
  paid_at timestamptz NOT NULL,
  PRIMARY KEY (message_id, day_index, recipient_account_id, part_index)
  )`,
  `CREATE TABLE IF NOT EXISTS message_credit_payer_snapshot (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency IN ('USD','CHF','EUR','PHP')),
  units bigint NOT NULL CHECK (units >= 0),
  PRIMARY KEY (message_id, account_id)
  )`,
  `DO $message_goal_repayable$
BEGIN
  ALTER TABLE message DROP CONSTRAINT IF EXISTS message_goal_repayable_chk;
  ALTER TABLE message ADD CONSTRAINT message_goal_repayable_chk
    CHECK (goal_repayable IS NOT TRUE OR (parent_id IS NULL AND goal_sats IS NOT NULL));
END
$message_goal_repayable$`,
  `DO $message_goal_term_days$
BEGIN
  ALTER TABLE message DROP CONSTRAINT IF EXISTS message_goal_term_days_chk;
  ALTER TABLE message ADD CONSTRAINT message_goal_term_days_chk
    CHECK (goal_term_days IS NULL OR (goal_repayable IS TRUE AND goal_term_days BETWEEN 1 AND 3650));
END
$message_goal_term_days$`,
  `CREATE INDEX IF NOT EXISTS message_feed_created_idx ON message (created_at DESC, id DESC) WHERE parent_id IS NULL AND deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS message_feed_popular_idx ON message (sats DESC, created_at DESC, id DESC) WHERE parent_id IS NULL AND deleted_at IS NULL AND sats > 0`,
  `CREATE INDEX IF NOT EXISTS message_external_author_idx
  ON message (lower(author_pubkey), created_at DESC, id DESC)
  WHERE account_id IS NULL AND deleted_at IS NULL AND author_pubkey IS NOT NULL`,
  TRANSLATION_SCHEMA_SQL,
  `DO $unwrap$
   DECLARE
     repair_row RECORD;
     unwrapped jsonb;
   BEGIN
     IF NOT EXISTS (
       SELECT 1
       FROM pg_trigger
       WHERE tgrelid = 'message'::regclass
         AND tgname = 'trg_db_change'
         AND NOT tgisinternal
     ) THEN
       RETURN;
     END IF;

     FOR repair_row IN
       SELECT id, nostr_event
       FROM message
       WHERE nostr_event IS NOT NULL
         AND jsonb_typeof(nostr_event) = 'string'
     LOOP
       BEGIN
         unwrapped := (repair_row.nostr_event #>> '{}')::jsonb;
       EXCEPTION WHEN data_exception OR statement_too_complex THEN
         RAISE WARNING 'Could not unwrap nostr_event for message id %', repair_row.id;
         CONTINUE;
       END;

       UPDATE message
       SET nostr_event = unwrapped,
           nostr_attempts = 0
       WHERE id = repair_row.id
         AND nostr_event IS NOT NULL
         AND jsonb_typeof(nostr_event) = 'string'
         AND nostr_event = repair_row.nostr_event;
     END LOOP;
   END;
   $unwrap$;`,
  `CREATE TABLE IF NOT EXISTS message_edit (
  id uuid PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  field text NOT NULL,
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  CONSTRAINT message_edit_field_chk CHECK (field IN ('text', 'place', 'shop_account'))
)`,
  `CREATE INDEX IF NOT EXISTS message_edit_message_created_idx
  ON message_edit (message_id, created_at DESC, id DESC)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS received_sats bigint`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_usd numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_chf numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_eur numeric(20, 2)`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_php numeric(20, 2)`,
  `UPDATE message AS m
SET received_sats = src.receipt_sats,
    sats = GREATEST(m.sats - src.receipt_sats, 0),
    received_fiat_usd = src.received_usd,
    fiat_usd = CASE WHEN src.received_usd IS NULL THEN m.fiat_usd ELSE m.fiat_usd - src.received_usd END,
    received_fiat_chf = src.received_chf,
    fiat_chf = CASE WHEN src.received_chf IS NULL THEN m.fiat_chf ELSE m.fiat_chf - src.received_chf END,
    received_fiat_eur = src.received_eur,
    fiat_eur = CASE WHEN src.received_eur IS NULL THEN m.fiat_eur ELSE m.fiat_eur - src.received_eur END,
    received_fiat_php = src.received_php,
    fiat_php = CASE WHEN src.received_php IS NULL THEN m.fiat_php ELSE m.fiat_php - src.received_php END
FROM (
  SELECT m2.id,
         COALESCE(SUM(r.sats), 0) AS receipt_sats,
         CASE
           WHEN COUNT(r.event_id) = 0 THEN NULL
           WHEN COUNT(i.fiat_usd) = COUNT(r.event_id) THEN SUM(i.fiat_usd)
           ELSE NULL
         END AS received_usd,
         CASE
           WHEN COUNT(r.event_id) = 0 THEN NULL
           WHEN COUNT(i.fiat_chf) = COUNT(r.event_id) THEN SUM(i.fiat_chf)
           ELSE NULL
         END AS received_chf,
         CASE
           WHEN COUNT(r.event_id) = 0 THEN NULL
           WHEN COUNT(i.fiat_eur) = COUNT(r.event_id) THEN SUM(i.fiat_eur)
           ELSE NULL
         END AS received_eur,
         CASE
           WHEN COUNT(r.event_id) = 0 THEN NULL
           WHEN COUNT(i.fiat_php) = COUNT(r.event_id) THEN SUM(i.fiat_php)
           ELSE NULL
         END AS received_php
  FROM message m2
  LEFT JOIN nostr_zap_receipt r ON r.message_id = m2.id
  LEFT JOIN LATERAL (
    SELECT fiat_usd, fiat_chf, fiat_eur, fiat_php
    FROM nostr_zap_ingest
    WHERE receipt_id = r.event_id
      AND outcome = 'indexed'
      AND message_id = r.message_id
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  ) i ON r.event_id IS NOT NULL
  WHERE m2.parent_id IS NOT NULL AND m2.received_sats IS NULL
  GROUP BY m2.id
) src
WHERE m.id = src.id AND m.parent_id IS NOT NULL AND m.received_sats IS NULL`,
  `UPDATE message SET received_sats = 0 WHERE received_sats IS NULL`,
  `ALTER TABLE message ALTER COLUMN received_sats SET DEFAULT 0`,
  `ALTER TABLE message ALTER COLUMN received_sats SET NOT NULL`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS first_post_free boolean`,
  `CREATE UNIQUE INDEX IF NOT EXISTS message_first_post_free_uidx
  ON message (account_id)
  WHERE first_post_free IS TRUE`,
  `CREATE INDEX IF NOT EXISTS message_invoice_ok_payment_hash_idx
  ON message_invoice (payment_hash, created_at DESC, id DESC)
  WHERE result = 'ok'`,
  `ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS heart boolean NOT NULL DEFAULT false`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_street text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_house_number text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_postal_code text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_city text`,
  `ALTER TABLE message ADD COLUMN IF NOT EXISTS place_country text`,
  `DO $message_place_address$
BEGIN
  ALTER TABLE message DROP CONSTRAINT IF EXISTS message_place_address_chk;
  ALTER TABLE message ADD CONSTRAINT message_place_address_chk
    CHECK (
      (place_street IS NULL AND place_house_number IS NULL AND place_postal_code IS NULL
        AND place_city IS NULL AND place_country IS NULL)
      OR
      (place_street IS NOT NULL AND place_house_number IS NOT NULL AND place_postal_code IS NOT NULL
        AND place_city IS NOT NULL AND place_country IS NOT NULL)
    );
END
$message_place_address$`,
];

/**
 * Apply {@link MESSAGE_SCHEMA_SQL} in order. Idempotent.
 *
 * @param sql - Parameter-bound SQL client.
 * @returns Resolves when every statement has executed.
 */
export async function migrateMessageSchema(sql: SqlClient): Promise<void> {
  for (const statement of MESSAGE_SCHEMA_SQL) {
    await sql.execute(statement);
  }
}

/** Copy a {@link ForumPhoto} so callers cannot mutate store buffers. */
function copyPhoto(photo: ForumPhoto): ForumPhoto {
  const copy: ForumPhoto = { contentType: photo.contentType, bytes: photo.bytes.slice() };
  if (photo.takenAt === null || photo.takenAt === undefined) {
    return copy;
  }
  copy.takenAt = photo.takenAt;
  return copy;
}

/** Civil capture times of length `photoCount` (null slots when omitted). */
function padPhotoTakenAts(
  stored: (string | null)[] | undefined,
  photoCount: number,
): (string | null)[] {
  if (photoCount === 0) {
    return [];
  }
  const times: (string | null)[] = [];
  for (let i = 0; i < photoCount; i += 1) {
    const slot = stored === undefined ? undefined : stored[i];
    times.push(typeof slot === 'string' ? slot : null);
  }
  return times;
}

/** Capture times stored on create (video already cleared extras). */
function photoTakenAtsForCreate(
  photo: ForumPhoto | undefined,
  extras: readonly ForumPhoto[],
): (string | null)[] {
  if (photo === undefined) {
    return [];
  }
  return [photo.takenAt ?? null, ...extras.map((item) => item.takenAt ?? null)];
}

/** Exclusive keyset predicate matching Postgres `(created_at, id) <` / `(sats, created_at, id) <`. */
function matchesFeedCursor(row: MessageRow, query: MessageFeedQuery): boolean {
  const cursor = query.cursor;
  if (cursor === null) {
    return true;
  }
  if (query.mode === 'popular') {
    if (cursor.k !== 's') {
      return true;
    }
    if (row.sats !== cursor.s) {
      return row.sats < cursor.s;
    }
  } else if (cursor.k !== 't') {
    return true;
  }
  const byTime = row.createdAt.getTime() - cursor.c.getTime();
  if (byTime !== 0) {
    return byTime < 0;
  }
  return row.id.localeCompare(cursor.i) < 0;
}

/** Copy a row so callers cannot mutate store internals. */
function copyRow(row: MessageRow): MessageRow {
  const deletedAt = row.deletedAt ?? null;
  const place = row.place;
  const copy: MessageRow = {
    ...row,
    hasPhoto: row.hasPhoto === true,
    hasVideo: row.hasVideo === true,
    videoContentType: row.videoContentType ?? null,
    parentId: row.parentId ?? null,
    authorPubkey: row.authorPubkey ?? null,
    accountId: row.accountId ?? null,
    amountUsd: row.amountUsd ?? null,
    amountChf: row.amountChf ?? null,
    amountEur: row.amountEur ?? null,
    amountPhp: row.amountPhp ?? null,
    receivedSats: row.receivedSats ?? 0,
    receivedAmountUsd: row.receivedAmountUsd ?? null,
    receivedAmountChf: row.receivedAmountChf ?? null,
    receivedAmountEur: row.receivedAmountEur ?? null,
    receivedAmountPhp: row.receivedAmountPhp ?? null,
    goalSats: row.goalSats ?? null,
    goalRepayable: row.goalRepayable === true ? true : null,
    goalTermDays: row.goalTermDays ?? null,
    goalFundedAt:
      row.goalFundedAt === undefined || row.goalFundedAt === null
        ? null
        : new Date(row.goalFundedAt.getTime()),
    goalClosedAt:
      row.goalClosedAt === undefined || row.goalClosedAt === null
        ? null
        : new Date(row.goalClosedAt.getTime()),
    goalDebtFrozen: row.goalDebtFrozen === true,
    goalCurrency: row.goalCurrency ?? null,
    goalAmount: row.goalAmount ?? null,
    goalAmountUsd: row.goalAmountUsd ?? null,
    goalAmountChf: row.goalAmountChf ?? null,
    goalAmountEur: row.goalAmountEur ?? null,
    goalAmountPhp: row.goalAmountPhp ?? null,
    createdAt: new Date(row.createdAt.getTime()),
    deletedAt: deletedAt === null ? null : new Date(deletedAt.getTime()),
    deletedBy: row.deletedBy ?? null,
    nostrEvent: row.nostrEvent === null ? null : { ...row.nostrEvent },
    place:
      place === undefined || place === null
        ? null
        : {
            lat: place.lat,
            lng: place.lng,
            label: place.label,
            address:
              place.address === undefined || place.address === null
                ? null
                : {
                    street: place.address.street,
                    houseNumber: place.address.houseNumber,
                    postalCode: place.address.postalCode,
                    city: place.address.city,
                    country: place.address.country,
                  },
          },
  };
  if (row.mentions !== undefined && row.mentions.length > 0) {
    copy.mentions = row.mentions.map((mark) => ({
      accountId: mark.accountId,
      username: mark.username,
    }));
  }
  // Absent on old rows. Assigning `undefined` breaks exactOptionalPropertyTypes.
  if (row.photoTakenAts !== undefined) {
    copy.photoTakenAts = [...row.photoTakenAts];
  }
  const shopAccount = row.shopAccount;
  copy.shopAccount =
    shopAccount === undefined || shopAccount === null
      ? null
      : { id: shopAccount.id, username: shopAccount.username, name: shopAccount.name };
  return copy;
}

/** Caller-owned clone of a jsonb `before` / `after` value. */
function cloneEditValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * Whether two shop-account snapshots are the same assignment.
 * Only the account id counts. A renamed username or display name is not a new assignment.
 */
function shopSnapshotsMatch(
  a: MessageShopAccount | null | undefined,
  b: { id: string; username: string; name: string } | null,
): boolean {
  const left = a ?? null;
  if (left === null || b === null) {
    return left === b;
  }
  return left.id === b.id;
}

/** Copy one history row (cloned `createdAt` and jsonb values). */
function copyEdit(row: MessageEditRow): MessageEditRow {
  return {
    id: row.id,
    messageId: row.messageId,
    actorId: row.actorId,
    createdAt: new Date(row.createdAt.getTime()),
    field: row.field,
    before: cloneEditValue(row.before),
    after: cloneEditValue(row.after),
  };
}

/**
 * Driver jsonb: parse a JSON string, otherwise keep the value (including `null`).
 * A text value that parses to something other than a string stays the stored text.
 */
function readStoredEditJson(value: unknown, field: MessageEditRow['field']): unknown {
  if (typeof value !== 'string') {
    return cloneEditValue(value);
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (field === 'text' && typeof parsed !== 'string') {
      return value;
    }
    return cloneEditValue(parsed);
  } catch {
    return value;
  }
}

/** Map a SQL `field` text onto {@link MessageEditRow.field}. */
function mapEditField(value: unknown): MessageEditRow['field'] {
  return value === 'place' || value === 'shop_account' ? value : 'text';
}

/**
 * A receipt counts toward the frozen credit when it was stored at or before
 * the note filled. A missing timestamp is a row from before that column.
 *
 * @param recordedAt - When the receipt was stored.
 * @param fundedAt - When the credit filled, or null while it is still open.
 * @returns Whether the receipt is part of the repayment plan.
 */
function receiptCountsTowardCredit(recordedAt: Date, freezeAtMs: number | null): boolean {
  if (freezeAtMs === null) {
    return true;
  }
  return recordedAt.getTime() <= freezeAtMs;
}

/** Newest `result === 'ok'` invoice matching `predicate`, or `undefined`. */
function newestOkInvoice(
  rows: readonly MessageInvoiceAttempt[],
  predicate: (row: MessageInvoiceAttempt) => boolean,
): MessageInvoiceAttempt | undefined {
  const matches = rows
    .filter((row) => row.result === 'ok' && predicate(row))
    .sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
  const first = matches[0];
  return first === undefined ? undefined : copyInvoiceAttempt(first);
}

function copyInvoiceAttempt(row: MessageInvoiceAttempt): MessageInvoiceAttempt {
  return {
    ...row,
    createdAt: new Date(row.createdAt.getTime()),
    zapRequest: row.zapRequest === null ? null : { ...row.zapRequest },
    lnurlResponse: row.lnurlResponse === null ? null : { ...row.lnurlResponse },
    conversationId: row.conversationId ?? null,
    conversationMessageId: row.conversationMessageId ?? null,
    heart: row.heart === true,
  };
}

/** Return the first non-empty NIP-57 `e` tag from a stored zap request. */
function zapRequestEventId(zapRequest: Record<string, unknown> | null): string | null {
  const tags = zapRequest?.['tags'];
  if (!Array.isArray(tags)) {
    return null;
  }
  for (const tag of tags) {
    if (Array.isArray(tag) && tag[0] === 'e' && typeof tag[1] === 'string' && tag[1] !== '') {
      return tag[1];
    }
  }
  return null;
}

/** Copy a zap ingest row so callers cannot mutate store internals. */
function copyZapIngest(row: ZapIngestRow): ZapIngestRow {
  return {
    ...row,
    amountUsd: row.amountUsd ?? null,
    amountChf: row.amountChf ?? null,
    amountEur: row.amountEur ?? null,
    amountPhp: row.amountPhp ?? null,
    createdAt: new Date(row.createdAt.getTime()),
    receipt: { ...row.receipt },
  };
}

function addPayerCents(current: bigint | null, amount: string | null | undefined): bigint | null {
  if (amount === null || amount === undefined) {
    return current;
  }
  const cents = fiatAmountToCents(amount);
  if (cents === null) {
    return current;
  }
  if (current === null) {
    return cents;
  }
  return current + cents;
}

function centsToAmount(cents: bigint): string {
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, '0');
  return `${whole}.${frac}`;
}

/** In-memory zap receipt (parent credit + optional gift-reply link). */
interface MemoryZapReceipt {
  messageId: string;
  sats: number;
  payerAccountId: string | null;
  payerPubkey: string | null;
  zapRequestId: string | null;
  giftReplyId: string | null;
  comment: string;
  /** Whether payer attribution must not enqueue a gift-reply retry. */
  suppressGiftReply: boolean;
  /** When the receipt was stored. */
  recordedAt: Date;
  /** Gift-time fiat snapshot supplied with the receipt. */
  fiat: FiatAmounts | null;
}

/** Recognized stills of one note: photo 0 and the extras with their stored index. */
interface StillSet {
  photo: ForumPhoto | null;
  extras: IndexedForumPhoto[];
}

/** Whether two still sets hold the same stills in order: stored index, content type and bytes. */
function sameStills(a: StillSet, b: StillSet): boolean {
  const left = [...(a.photo === null ? [] : [{ index: 0, photo: a.photo }]), ...a.extras];
  const right = [...(b.photo === null ? [] : [{ index: 0, photo: b.photo }]), ...b.extras];
  if (left.length !== right.length) return false;
  return left.every((item, position) => {
    const other = right[position] as IndexedForumPhoto;
    const bytes = item.photo.bytes;
    return (
      item.index === other.index &&
      item.photo.contentType === other.photo.contentType &&
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).equals(other.photo.bytes)
    );
  });
}

/**
 * Process-local {@link MessageStore}. Used in tests and when no database URL
 * is configured — the process still boots. Photos live in a private map, not
 * on listed rows.
 */
export class InMemoryMessageStore implements MessageStore {
  readonly #rows: MessageRow[];
  #profileNoteIds: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined =
    undefined;
  /** Kind:9735 event id → receipt; cleared when that parent message is deleted. */
  readonly #receipts = new Map<string, MemoryZapReceipt>();
  /**
   * Receipt time of the zap that filled each credit. Later receipts are not
   * part of the plan. A credit whose funded time was stored up front has no
   * watermark, so every receipt still counts.
   */
  readonly #creditFreezeAt = new Map<string, number>();
  readonly #repaymentParts: Array<RepaymentPartRow & { paidAt: Date }> = [];
  readonly #accountLocks = new Map<string, Promise<void>>();
  readonly #messageLocks = new Map<string, Promise<void>>();
  readonly #creditPayerSnapshots = new Map<
    string,
    { currency: 'USD' | 'CHF' | 'EUR' | 'PHP'; unitsByAccount: Map<string, bigint> }
  >();
  readonly #repayments: {
    messageId: string;
    dayIndex: number;
    recipientAccountId: string;
    dueSats: number;
    paidAt: Date;
  }[] = [];
  /** Lowercase payment hash → durable-for-process receipt ownership tombstone. */
  readonly #zapPayments = new Map<string, { receiptEventId: string; createdAt: Date }>();
  readonly #photos = new Map<string, ForumPhoto>();
  /** Extra stills; array index 0 = idx 1. */
  readonly #extraPhotos = new Map<string, ForumPhoto[]>();
  /**
   * Photo revision per message id, raised by every write that changes the
   * recognized stills (see {@link InMemoryMessageStore.photoRevision}).
   * Never removed, so a revision never goes back.
   */
  readonly #photoRevisions = new Map<string, number>();
  readonly #invoiceAttempts: MessageInvoiceAttempt[] = [];
  readonly #zapIngests: ZapIngestRow[] = [];
  readonly #zappers = new Map<string, NostrZapperRow>();
  readonly #blockedPubkeys = new Map<string, NostrBlockedPubkeyRow>();
  readonly #edits: MessageEditRow[] = [];
  /** Account ids with a free first post still being stored. */
  readonly #firstPostClaims = new Set<string>();
  readonly #paymentFiat: Required<PaymentFiatStoreOptions>;

  /**
   * @param seed - Optional seed rows; copied into private storage. Seeded rows
   * default to `hasPhoto: false` when omitted on the input object.
   */
  constructor(seed: readonly MessageRow[] = [], options: PaymentFiatStoreOptions = {}) {
    this.#rows = seed.map((row) => copyRow(row));
    this.#paymentFiat = {
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      fiatRates: options.fiatRates ?? new InMemoryFiatStore(),
      now: options.now ?? Date.now,
    };
  }

  /** Attach or clear the derived listed-shop npub on one in-memory row. */
  setShopNpub(id: string, npub: string | null): void {
    const row = this.#rows.find((item) => item.id === id);
    if (row !== undefined) row.shopNpub = npub;
  }

  /**
   * Photo revision of `id`, read without touching any photo bytes.
   *
   * `0` until a write changes the stills {@link InMemoryMessageStore.getPhotoSet}
   * returns (photo 0 or an extra: index, content type or bytes), then raised
   * by one per such write (`create`, `updatePhoto`, `replacePhotos`,
   * `deleteById`). A write that stores the same stills leaves it unchanged.
   * `InMemoryShopIdentityStore` uses it as its photo fingerprint, so its
   * queue sync reads no photo bytes.
   *
   * @param id - Message id (unknown ids are `0`).
   * @returns The current revision.
   */
  photoRevision(id: string): number {
    return this.#photoRevisions.get(id) ?? 0;
  }

  /** Raise the photo revision of `id` when its recognized stills differ from `before`. */
  #notePhotoWrite(id: string, before: StillSet): void {
    if (!sameStills(before, this.#knownStills(id))) {
      this.#photoRevisions.set(id, this.photoRevision(id) + 1);
    }
  }

  /** Copy a row and set `hasPhoto` / `photoCount` from the photo maps. */
  #withListedMedia(row: MessageRow): MessageRow {
    const copy = copyRow(row);
    const hasPhoto0 = this.#photos.has(row.id) || row.hasPhoto === true;
    copy.hasPhoto = hasPhoto0;
    copy.hasVideo = row.hasVideo === true;
    copy.videoContentType = row.videoContentType ?? null;
    copy.photoCount = (hasPhoto0 ? 1 : 0) + (this.#extraPhotos.get(row.id)?.length ?? 0);
    copy.photoTakenAts = padPhotoTakenAts(row.photoTakenAts, copy.photoCount);
    return copy;
  }

  #listShops(match: (row: MessageRow) => boolean, limit: number): MessageListRow[] {
    const shops = this.#rows.filter(match);
    const sorted = [...shops].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return sorted.slice(0, limit).map((row) => {
      const copy = this.#withListedMedia(row);
      const replyCount = this.#rows.filter(
        (child) =>
          child.parentId === row.id &&
          child.deletedAt === null &&
          (child.accountId !== null ||
            (child.authorPubkey !== null && this.#zappers.has(child.authorPubkey.toLowerCase()))),
      ).length;
      return { ...copy, replyCount };
    });
  }

  /**
   * Newest-first top-level notes only, capped at `limit`, with `replyCount`
   * of live attributed children (`deletedAt` null and either an account or a
   * recorded zapper pubkey).
   *
   * @param limit - Maximum rows.
   * @returns A new array of list row copies; mutating it does not change the store.
   * Listed objects include `hasVideo` / `videoContentType` but never expose
   * photo or video bytes (video lives on disk under `MEDIA_DIR`).
   */
  listLatest(limit: number): Promise<MessageListRow[]> {
    const topLevel = this.#rows.filter((row) => row.parentId === null && row.deletedAt === null);
    const sorted = [...topLevel].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(
      sorted.slice(0, limit).map((row) => {
        const copy = this.#withListedMedia(row);
        const replyCount = this.#rows.filter(
          (child) =>
            child.parentId === row.id &&
            child.deletedAt === null &&
            (child.accountId !== null ||
              (child.authorPubkey !== null && this.#zappers.has(child.authorPubkey.toLowerCase()))),
        ).length;
        return { ...copy, replyCount };
      }),
    );
  }

  /**
   * Bind a provider of name-copy profile-note ids omitted by {@link listFeed}.
   * The provider should return name-copy ids, not every profile note. A real
   * About me id is not included.
   *
   * @param provider - Returns name-copy ids stored as `account.profileMessageId`.
   */
  useProfileNoteIds(provider: () => Promise<ReadonlySet<string>> | ReadonlySet<string>): void {
    this.#profileNoteIds = provider;
  }

  /**
   * Live top-level notes for a forum feed page (`parentId` null, `deletedAt`
   * null), capped at `query.limit`, with `replyCount` of live attributed
   * children (`deletedAt` null and either an account or a recorded zapper pubkey).
   * Profile notes are omitted when {@link useProfileNoteIds} was set.
   *
   * @param query - Mode, limit, exclusive keyset cursor, staff ids, and optional hashtag and country.
   * @returns A new array of list row copies; mutating it does not change the store.
   */
  async listFeed(query: MessageFeedQuery): Promise<MessageListRow[]> {
    const profileNoteIds =
      this.#profileNoteIds === undefined ? undefined : await this.#profileNoteIds();
    const topLevel = this.#rows.filter((row) => {
      if (row.parentId !== null || row.deletedAt !== null) {
        return false;
      }
      if (profileNoteIds !== undefined && profileNoteIds.has(row.id)) {
        return false;
      }
      if (query.mode === 'unpaid') {
        return row.sats === 0;
      }
      if (query.mode === 'active') {
        const unpaidStaff =
          row.accountId !== null &&
          query.staffAccountIds.has(row.accountId) &&
          (row.goalSats ?? null) === null &&
          (row.goalCurrency ?? null) === null;
        return row.sats > 0 || unpaidStaff;
      }
      if (query.mode === 'popular') {
        return row.sats > 0;
      }
      return true;
    });
    const hashtag = query.hashtag;
    const tagged =
      typeof hashtag === 'string' && hashtag !== ''
        ? topLevel.filter((row) => textHasHashtagToken(row.text, hashtag))
        : topLevel;
    const country = query.country;
    const located =
      typeof country === 'string' && country !== ''
        ? tagged.filter(
            (row) =>
              row.place !== undefined &&
              row.place !== null &&
              placeCountryCode(row.place) === country,
          )
        : tagged;
    const sorted = [...located].sort((a, b) => {
      if (query.mode === 'popular') {
        const bySats = b.sats - a.sats;
        if (bySats !== 0) {
          return bySats;
        }
      }
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    const afterCursor = sorted.filter((row) => matchesFeedCursor(row, query));
    return afterCursor.slice(0, query.limit).map((row) => {
      const copy = this.#withListedMedia(row);
      const replyCount = this.#rows.filter(
        (child) =>
          child.parentId === row.id &&
          child.deletedAt === null &&
          (child.accountId !== null ||
            (child.authorPubkey !== null && this.#zappers.has(child.authorPubkey.toLowerCase()))),
      ).length;
      return { ...copy, replyCount };
    });
  }

  /**
   * Oldest-first attributed replies for `parentId` (account or zapper
   * pubkey). Live-only unless `includeHidden` is `true`.
   *
   * @param parentId - Parent note id.
   * @param limit - Max rows (default 200).
   * @param includeHidden - When `true`, include hidden children.
   * @returns Reply row copies.
   */
  listReplies(
    parentId: string,
    limit: number = 200,
    includeHidden?: boolean,
  ): Promise<MessageRow[]> {
    const replies = this.#rows
      .filter(
        (row) =>
          row.parentId === parentId &&
          (includeHidden === true || row.deletedAt === null) &&
          (row.accountId !== null ||
            (row.authorPubkey !== null && this.#zappers.has(row.authorPubkey.toLowerCase()))),
      )
      .sort((a, b) => {
        const byTime = a.createdAt.getTime() - b.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return a.id.localeCompare(b.id);
      })
      .slice(0, limit)
      .map((row) => this.#withListedMedia(row));
    return Promise.resolve(replies);
  }

  /**
   * Newest-first live replies with a non-empty event id, capped at `limit`.
   * No zapper-attribution filter. Listed objects never expose photo or video
   * bytes.
   *
   * @param limit - Maximum rows.
   * @returns Reply row copies.
   */
  listRecentReplies(limit: number): Promise<MessageRow[]> {
    const replies = this.#rows
      .filter(
        (row) =>
          row.parentId !== null &&
          row.deletedAt === null &&
          row.eventId !== null &&
          row.eventId !== '',
      )
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      })
      .slice(0, limit)
      .map((row) => this.#withListedMedia(row));
    return Promise.resolve(replies);
  }

  /**
   * Direct-child ids of `parentId` (any `deletedAt`).
   *
   * @param parentId - Parent note id.
   * @returns Child ids; empty when unknown or childless.
   */
  listChildIds(parentId: string): Promise<string[]> {
    return Promise.resolve(
      this.#rows.filter((row) => row.parentId === parentId).map((row) => row.id),
    );
  }

  /**
   * Living notes and replies per UTC day. Soft-hidden rows are omitted.
   * Days with no rows are absent.
   *
   * @returns One entry per day that has a living row, oldest day first.
   */
  postCountsByUtcDay(): Promise<PostDayCount[]> {
    const counts = new Map<string, number>();
    for (const row of this.#rows) {
      if (row.deletedAt !== null) {
        continue;
      }
      const day = row.createdAt.toISOString().slice(0, 10);
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    return Promise.resolve(
      [...counts.entries()]
        .sort((left, right) => left[0].localeCompare(right[0]))
        .map(([day, postCount]) => ({ day, postCount })),
    );
  }

  /**
   * Newest-first forum rows for operator debug, including replies and
   * soft-hidden notes, capped at `limit`.
   *
   * @param limit - Maximum rows.
   * @returns A new array of row copies; mutating it does not change the store.
   *   Listed objects never expose photo or video bytes.
   */
  listDebug(limit: number): Promise<MessageRow[]> {
    const sorted = [...this.#rows].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(sorted.slice(0, limit).map((row) => this.#withListedMedia(row)));
  }

  /**
   * Newest-hidden-first forum rows for the staff hidden log, including
   * replies, capped at `limit`. Live rows (`deletedAt` null) are omitted.
   *
   * @param limit - Maximum rows.
   * @returns A new array of row copies; mutating it does not change the store.
   *   Listed objects never expose photo or video bytes.
   */
  listHidden(limit: number): Promise<MessageRow[]> {
    const hidden = this.#rows.filter((row) => row.deletedAt !== null);
    const sorted = [...hidden].sort((a, b) => {
      const byTime = (b.deletedAt as Date).getTime() - (a.deletedAt as Date).getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(sorted.slice(0, limit).map((row) => this.#withListedMedia(row)));
  }

  /**
   * Up to two stored ids whose string form starts with `prefix`
   * (case-insensitive), including soft-hidden rows.
   *
   * @param prefix - Hex prefix; lowercased, not trimmed.
   * @returns At most two id strings in stored form.
   */
  listIdsByPrefix(prefix: string): Promise<string[]> {
    const needle = prefix.toLowerCase();
    const ids: string[] = [];
    for (const row of this.#rows) {
      if (row.id.toLowerCase().startsWith(needle)) {
        ids.push(row.id);
        if (ids.length === 2) {
          break;
        }
      }
    }
    return Promise.resolve(ids);
  }

  /**
   * Live top-level notes with both place coordinates, newest first.
   *
   * @param limit - Maximum rows.
   * @returns Pin row copies (no photo bytes).
   */
  listPlaces(limit: number): Promise<
    Array<{
      id: string;
      name: string;
      createdAt: Date;
      lat: number;
      lng: number;
      label: string | null;
      address: ForumPlaceAddress | null;
      accountId: string | null;
      shop: boolean;
      shopNpub: string | null;
    }>
  > {
    const pinned = this.#rows.filter((row) => {
      if (row.parentId !== null || row.deletedAt !== null) {
        return false;
      }
      const place = row.place;
      if (place === undefined || place === null) {
        return false;
      }
      return typeof place.lat === 'number' && typeof place.lng === 'number';
    });
    const sorted = [...pinned].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(
      sorted.slice(0, limit).map((row) => {
        const place = row.place as ForumPlace;
        const shop = textHasHashtagToken(row.text, '21GiftsShop');
        return {
          id: row.id,
          name: row.name,
          createdAt: new Date(row.createdAt.getTime()),
          lat: place.lat,
          lng: place.lng,
          label: place.label,
          address:
            place.address === undefined || place.address === null
              ? null
              : {
                  street: place.address.street,
                  houseNumber: place.address.houseNumber,
                  postalCode: place.address.postalCode,
                  city: place.address.city,
                  country: place.address.country,
                },
          accountId: row.accountId,
          shop,
          shopNpub: isListedShop(row) ? (row.shopNpub ?? null) : null,
        };
      }),
    );
  }

  /**
   * Live top-level shop pins with a till account and a shop identity,
   * newest first (see {@link MessageStore.listShopPins}).
   *
   * @param limit - Maximum rows.
   * @returns Shop pin row copies (no photo bytes).
   */
  listShopPins(limit: number): Promise<ShopPinRow[]> {
    const pins = this.#rows.filter(
      (row) =>
        row.parentId === null &&
        row.deletedAt === null &&
        row.place !== undefined &&
        row.place !== null &&
        row.shopAccount !== undefined &&
        row.shopAccount !== null &&
        row.shopNpub !== undefined &&
        row.shopNpub !== null &&
        textHasHashtagToken(row.text, '21GiftsShop'),
    );
    const sorted = [...pins].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
    });
    return Promise.resolve(
      sorted.slice(0, limit).map((row) => {
        const place = row.place as ForumPlace;
        const photo = this.#photos.get(row.id);
        return {
          id: row.id,
          text: row.text,
          place: {
            lat: place.lat,
            lng: place.lng,
            label: place.label,
            address: place.address === null ? null : { ...place.address },
          },
          // The filter above already kept only rows with an npub.
          shopNpub: isListedShop(row) ? (row.shopNpub as string) : null,
          photoContentType:
            photo !== undefined && FORUM_PHOTO_TYPES.has(photo.contentType)
              ? photo.contentType
              : null,
        };
      }),
    );
  }

  /**
   * Live top-level notes with a current shop account. Does not filter the
   * shop hashtag.
   *
   * @returns Note id, assigned account id, and text copies.
   */
  listLiveAssignedShops(): Promise<ShopNoteRef[]> {
    const listed: ShopNoteRef[] = [];
    for (const row of this.#rows) {
      if (row.parentId !== null || row.deletedAt !== null) {
        continue;
      }
      const shop = row.shopAccount;
      if (shop === undefined || shop === null || shop.id === '') {
        continue;
      }
      listed.push({ id: row.id, accountId: shop.id, text: row.text });
    }
    return Promise.resolve(listed);
  }

  /**
   * Non-null event ids for published/pending signed notes (inbound reply REQ).
   * Top-level only (`parentId` null). Newest `createdAt` then `id` first.
   *
   * @param limit - Max ids.
   * @returns Event id list, newest first.
   */
  listPublishedEventIds(limit: number): Promise<string[]> {
    const ids = this.#rows
      .filter((row) => row.eventId !== null && row.parentId === null && row.deletedAt === null)
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
      })
      .slice(0, limit)
      .map((row) => row.eventId as string);
    return Promise.resolve(ids);
  }

  /**
   * Append a copy of `row` and optional photo and video; return a copy.
   * An existing `id` returns the stored row (gift-reply retries), even if that
   * row's parent was later deleted. A non-null `eventId` that already exists
   * returns the stored row (same uniqueness as
   * `message_event_id_uidx` and conversation `appendMessage`). Live unsigned
   * media (`eventId` null) with the same account, parent, fingerprint, and place
   * returns the existing row without appending or writing a second video file.
   * A different place throws `place conflicts with live media`. A reply is
   * compared after its pin is cleared, so an incoming reply pin does not
   * conflict with the stored null.
   * A non-null `parentId` requires a live parent (`deletedAt` null); a missing
   * or soft-hidden parent throws and does not append. Replies store
   * `goalSats` null even when the row carried a positive ask, store
   * `goalRepayable` null even when the row carried `true`, store
   * `goalTermDays` null even when the row carried a term, and store
   * `place` null even when the row carried a pin.
   *
   * @param row - Message to store.
   * @param photo - Optional photo (bytes copied).
   * @param video - Optional forum video (MIME on the row; bytes via `writeForumVideo` / disk).
   * @param extraPhotos - Optional extra stills (indices 1..n, max 9). Ignored when `video` is set.
   * @returns A copy of the stored row with `hasPhoto` from `photo`,
   *   `photoCount` from photo 0 plus extras, and `hasVideo` / `videoContentType`
   *   from `video`.
   */
  async create(
    row: MessageRow,
    photo?: ForumPhoto,
    video?: ForumVideo,
    extraPhotos?: readonly ForumPhoto[],
    fiat?: FiatAmounts | null,
  ): Promise<MessageRow> {
    const existingById = this.#rows.find((item) => item.id === row.id);
    if (existingById !== undefined) {
      return copyRow(existingById);
    }
    if (row.eventId !== null) {
      const existing = this.#rows.find((item) => item.eventId === row.eventId);
      if (existing !== undefined) {
        return copyRow(existing);
      }
    }
    const extras = video !== undefined ? [] : [...(extraPhotos ?? [])];
    if (extras.length > 0 && photo === undefined) {
      throw new Error('extra photos require photo 0');
    }
    const contentFp =
      (photo !== undefined || video !== undefined) && row.accountId !== null && row.eventId === null
        ? video !== undefined
          ? forumContentFingerprint(row.text, video.bytes)
          : extras.length > 0
            ? forumContentFingerprint(
                row.text,
                photo!.bytes,
                extras.map((item) => item.bytes),
              )
            : forumContentFingerprint(row.text, photo!.bytes)
        : null;
    if (contentFp !== null && row.accountId !== null) {
      const existing = await this.findLiveByAccountContent(
        row.accountId,
        row.parentId ?? null,
        contentFp,
      );
      if (existing !== undefined) {
        const placeForMatch = row.parentId !== null ? null : (row.place ?? null);
        if (!placesMatch(existing.place ?? null, placeForMatch)) {
          throw new Error('place conflicts with live media');
        }
        return existing;
      }
    }
    const hasPhoto = photo !== undefined;
    const hasVideo = video !== undefined;
    const snapshot = await resolvePaymentFiat(row.sats, row.createdAt, fiat, this.#paymentFiat);
    const stored = copyRow({
      ...unsignedNostrDefaults(),
      ...row,
      hasPhoto,
      hasVideo,
      videoContentType: video === undefined ? null : video.contentType,
      contentFp,
      photoCount: (hasPhoto ? 1 : 0) + extras.length,
      amountUsd: snapshot?.usd ?? null,
      amountChf: snapshot?.chf ?? null,
      amountEur: snapshot?.eur ?? null,
      amountPhp: snapshot?.php ?? null,
      photoTakenAts: photoTakenAtsForCreate(photo, extras),
      ...(typeof video?.takenAt === 'string' ? { videoTakenAt: video.takenAt } : {}),
    });
    applyStoredGoal(stored);
    stored.place = stored.parentId !== null ? null : (stored.place ?? null);
    // A reply never stores a shop account. A top-level note keeps the one on the row.
    if (stored.parentId !== null) {
      stored.shopAccount = null;
      const parent = this.#rows.find((item) => item.id === stored.parentId);
      if (parent === undefined || parent.deletedAt !== null) {
        throw new Error('parent missing or deleted');
      }
    }
    if (video !== undefined) {
      await writeForumVideo(stored.id, video);
    }
    this.#rows.push(stored);
    const before = this.#knownStills(stored.id);
    if (photo !== undefined) {
      this.#photos.set(stored.id, copyPhoto(photo));
    }
    if (extras.length > 0) {
      this.#extraPhotos.set(
        stored.id,
        extras.map((item) => copyPhoto(item)),
      );
    }
    this.#notePhotoWrite(stored.id, before);
    return this.#withListedMedia(stored);
  }

  /**
   * Oldest live row for the same account, parent, and content fingerprint.
   *
   * @param accountId - Author account id.
   * @param parentId - Parent note id, or `null` for top-level.
   * @param contentFp - Content fingerprint hex.
   * @returns A copy of the oldest matching live row, or `undefined`.
   */
  findLiveByAccountContent(
    accountId: string,
    parentId: string | null,
    contentFp: string,
  ): Promise<MessageRow | undefined> {
    const matches = this.#rows.filter((row) => {
      if (row.accountId !== accountId || row.deletedAt !== null) {
        return false;
      }
      if ((row.contentFp ?? null) !== contentFp) {
        return false;
      }
      if (parentId === null) {
        return row.parentId === null;
      }
      return row.parentId === parentId;
    });
    // Live media collapse keeps at most one match; append order is oldest-first.
    const first = matches[0];
    return Promise.resolve(first === undefined ? undefined : this.#withListedMedia(first));
  }

  /**
   * Whether `accountId` has at least one live forum row that is not `excludeId`.
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching live row exists.
   */
  accountHasLivePost(accountId: string, excludeId: string | null): Promise<boolean> {
    const found = this.#rows.some(
      (row) =>
        row.accountId === accountId &&
        row.deletedAt === null &&
        (excludeId === null || row.id !== excludeId),
    );
    return Promise.resolve(found);
  }

  /**
   * Whether `accountId` has at least one live top-level forum row that is
   * not `excludeId`.
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching live top-level row exists.
   */
  accountHasLiveTopLevelPost(accountId: string, excludeId: string | null): Promise<boolean> {
    const found = this.#rows.some(
      (row) =>
        row.accountId === accountId &&
        row.deletedAt === null &&
        row.parentId === null &&
        (excludeId === null || row.id !== excludeId),
    );
    return Promise.resolve(found);
  }

  /**
   * Whether `accountId` has at least one top-level forum row that is not
   * `excludeId`, live or soft-hidden.
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching top-level row exists.
   */
  accountHasTopLevelPost(accountId: string, excludeId: string | null): Promise<boolean> {
    const found = this.#rows.some(
      (row) =>
        row.accountId === accountId &&
        row.parentId === null &&
        (excludeId === null || row.id !== excludeId),
    );
    return Promise.resolve(found);
  }

  /**
   * Insert a text-only top-level note as the account's free first post.
   * A claim set keeps a second concurrent call for the same account out
   * while the first one is still storing.
   *
   * @param row - Fully formed top-level row (`parentId` null, `accountId` set).
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns The stored row, or `undefined` when the account already has a top-level note.
   * @throws Error `first post must be a top-level note of an account` for a reply or a null account.
   */
  async createFirstPost(
    row: MessageRow,
    excludeId: string | null,
  ): Promise<MessageRow | undefined> {
    const accountId = row.accountId;
    if (accountId === null || row.parentId !== null) {
      throw new Error('first post must be a top-level note of an account');
    }
    if (this.#firstPostClaims.has(accountId)) {
      return undefined;
    }
    this.#firstPostClaims.add(accountId);
    try {
      if (await this.accountHasTopLevelPost(accountId, excludeId)) {
        return undefined;
      }
      return await this.create(row);
    } finally {
      this.#firstPostClaims.delete(accountId);
    }
  }

  /**
   * Whether `accountId` has at least one live top-level forum row that is
   * not `excludeId` and has media (photo 0, extra stills, or video).
   *
   * @param accountId - Author account id.
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns `true` when a matching live top-level media row exists.
   */
  accountHasLiveTopLevelMediaPost(accountId: string, excludeId: string | null): Promise<boolean> {
    const found = this.#rows.some(
      (row) =>
        row.accountId === accountId &&
        row.deletedAt === null &&
        row.parentId === null &&
        (excludeId === null || row.id !== excludeId) &&
        ((this.#extraPhotos.get(row.id)?.length ?? 0) > 0 ||
          this.#photos.has(row.id) ||
          row.hasVideo === true),
    );
    return Promise.resolve(found);
  }

  /**
   * Newest live top-level photo or video for `accountId`, including About me.
   *
   * @param accountId - Author account id.
   * @returns Message id, or `null` when none.
   */
  latestLiveTopLevelMediaId(accountId: string): Promise<string | null> {
    const matches = this.#rows.filter(
      (row) =>
        row.accountId === accountId &&
        row.deletedAt === null &&
        row.parentId === null &&
        ((this.#extraPhotos.get(row.id)?.length ?? 0) > 0 ||
          this.#photos.has(row.id) ||
          row.hasVideo === true),
    );
    matches.sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
    });
    return Promise.resolve(matches[0]?.id ?? null);
  }

  /**
   * Whether a `Welcome` reply authored by `platformAccountId` — the platform
   * or the Fond account — exists under one of the account's notes.
   *
   * @param accountId - Member whose notes are checked.
   * @param platformAccountId - Platform or Fond account id.
   * @returns `true` when such a reply exists (live or soft-hidden).
   */
  accountHasWelcomeGift(accountId: string, platformAccountId: string): Promise<boolean> {
    const authored = new Set(
      this.#rows.filter((row) => row.accountId === accountId).map((row) => row.id),
    );
    return Promise.resolve(
      this.#rows.some(
        (row) =>
          row.accountId === platformAccountId &&
          row.parentId !== null &&
          authored.has(row.parentId) &&
          row.text.trim() === 'Welcome',
      ),
    );
  }

  /**
   * Live post/reply totals for one 21.gifts author.
   *
   * @param accountId - Author account id.
   * @returns `{ postCount, replyCount }` (zeros when empty).
   */
  countByAccount(accountId: string): Promise<AccountMessageCounts> {
    let postCount = 0;
    let replyCount = 0;
    for (const row of this.#rows) {
      if (row.accountId !== accountId || row.deletedAt !== null) {
        continue;
      }
      if (row.parentId === null) {
        postCount += 1;
      } else {
        replyCount += 1;
      }
    }
    return Promise.resolve({ postCount, replyCount });
  }

  /**
   * Live post/reply totals for one external Nostr author.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @returns `{ postCount, replyCount }` (zeros when empty).
   */
  countByPubkey(pubkey: string): Promise<AccountMessageCounts> {
    const key = pubkey.toLowerCase();
    const isZapper = this.#zappers.has(key);
    let postCount = 0;
    let replyCount = 0;
    for (const row of this.#rows) {
      if (
        row.accountId !== null ||
        row.deletedAt !== null ||
        row.authorPubkey === null ||
        row.authorPubkey.toLowerCase() !== key
      ) {
        continue;
      }
      if (row.parentId === null) {
        postCount += 1;
      } else if (isZapper) {
        replyCount += 1;
      }
    }
    return Promise.resolve({ postCount, replyCount });
  }

  /**
   * Uncapped count of live attributed direct children of `parentId`.
   *
   * @param parentId - Parent message id.
   * @returns Count of matching children (0 when none or the id is unknown).
   */
  countAttributedReplies(parentId: string): Promise<number> {
    const replyCount = this.#rows.filter(
      (child) =>
        child.parentId === parentId &&
        child.deletedAt === null &&
        (child.accountId !== null ||
          (child.authorPubkey !== null && this.#zappers.has(child.authorPubkey.toLowerCase()))),
    ).length;
    return Promise.resolve(replyCount);
  }

  /**
   * Newest-first live top-level notes for `accountId`, capped at `limit`,
   * with `replyCount` of live attributed children (account or recorded zapper
   * pubkey).
   *
   * @param accountId - Author account id.
   * @param limit - Maximum rows.
   * @returns A new array of list row copies.
   */
  listPostsByAccount(accountId: string, limit: number): Promise<MessageListRow[]> {
    const posts = this.#rows.filter(
      (row) => row.parentId === null && row.deletedAt === null && row.accountId === accountId,
    );
    const sorted = [...posts].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(
      sorted.slice(0, limit).map((row) => {
        const copy = this.#withListedMedia(row);
        const replyCount = this.#rows.filter(
          (child) =>
            child.parentId === row.id &&
            child.deletedAt === null &&
            (child.accountId !== null ||
              (child.authorPubkey !== null && this.#zappers.has(child.authorPubkey.toLowerCase()))),
        ).length;
        return { ...copy, replyCount };
      }),
    );
  }

  /**
   * Newest-first live top-level notes for an external pubkey, capped at
   * `limit`, with `replyCount` of live attributed children (account or
   * recorded zapper pubkey).
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows.
   * @returns A new array of list row copies.
   */
  listPostsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]> {
    const key = pubkey.toLowerCase();
    const posts = this.#rows.filter(
      (row) =>
        row.parentId === null &&
        row.deletedAt === null &&
        row.accountId === null &&
        row.authorPubkey !== null &&
        row.authorPubkey.toLowerCase() === key,
    );
    const sorted = [...posts].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(
      sorted.slice(0, limit).map((row) => {
        const copy = this.#withListedMedia(row);
        const replyCount = this.#rows.filter(
          (child) =>
            child.parentId === row.id &&
            child.deletedAt === null &&
            (child.accountId !== null ||
              (child.authorPubkey !== null && this.#zappers.has(child.authorPubkey.toLowerCase()))),
        ).length;
        return { ...copy, replyCount };
      }),
    );
  }

  /**
   * Uncapped live top-level `#21GiftsShop` notes for one 21.gifts account.
   *
   * @param accountId - Shop account id, or author account id when unassigned.
   * @returns Count of matching shops (0 when none).
   */
  countShopsByAccount(accountId: string): Promise<number> {
    let shopCount = 0;
    for (const row of this.#rows) {
      if (isAccountShop(row, accountId)) {
        shopCount += 1;
      }
    }
    return Promise.resolve(shopCount);
  }

  /**
   * Newest-first live top-level `#21GiftsShop` notes for one 21.gifts
   * account, capped at `limit`, with `replyCount` of live attributed
   * children (account or recorded zapper pubkey).
   *
   * @param accountId - Shop account id, or author account id when unassigned.
   * @param limit - Maximum rows.
   * @returns A new array of list row copies.
   */
  listShopsByAccount(accountId: string, limit: number): Promise<MessageListRow[]> {
    return Promise.resolve(this.#listShops((row) => isAccountShop(row, accountId), limit));
  }

  /**
   * Uncapped live top-level `#21GiftsShop` notes for one external pubkey.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @returns Count of matching shops (0 when none).
   */
  countShopsByPubkey(pubkey: string): Promise<number> {
    const key = pubkey.toLowerCase();
    let shopCount = 0;
    for (const row of this.#rows) {
      if (isPubkeyShop(row, key)) {
        shopCount += 1;
      }
    }
    return Promise.resolve(shopCount);
  }

  /**
   * Newest-first live top-level `#21GiftsShop` notes for one external
   * pubkey, capped at `limit`, with `replyCount` of live attributed
   * children (account or recorded zapper pubkey).
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows.
   * @returns A new array of list row copies.
   */
  listShopsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]> {
    const key = pubkey.toLowerCase();
    return Promise.resolve(this.#listShops((row) => isPubkeyShop(row, key), limit));
  }

  /**
   * Uncapped live top-level credit notes for one 21.gifts account.
   *
   * @param accountId - Author account id.
   * @returns Count of matching credits (0 when none).
   */
  countCreditsByAccount(accountId: string): Promise<number> {
    let creditCount = 0;
    for (const row of this.#rows) {
      if (isAccountCredit(row, accountId)) {
        creditCount += 1;
      }
    }
    return Promise.resolve(creditCount);
  }

  /**
   * Newest-first live top-level credit notes for one 21.gifts
   * account, capped at `limit`, with `replyCount` of live attributed
   * children (account or recorded zapper pubkey).
   *
   * @param accountId - Author account id.
   * @param limit - Maximum rows.
   * @returns A new array of list row copies.
   */
  listCreditsByAccount(accountId: string, limit: number): Promise<MessageListRow[]> {
    return Promise.resolve(this.#listShops((row) => isAccountCredit(row, accountId), limit));
  }

  /**
   * Uncapped live top-level credit notes for one external pubkey.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @returns Count of matching credits (0 when none).
   */
  countCreditsByPubkey(pubkey: string): Promise<number> {
    const key = pubkey.toLowerCase();
    let creditCount = 0;
    for (const row of this.#rows) {
      if (isPubkeyCredit(row, key)) {
        creditCount += 1;
      }
    }
    return Promise.resolve(creditCount);
  }

  /**
   * Newest-first live top-level credit notes for one external
   * pubkey, capped at `limit`, with `replyCount` of live attributed
   * children (account or recorded zapper pubkey).
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows.
   * @returns A new array of list row copies.
   */
  listCreditsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]> {
    const key = pubkey.toLowerCase();
    return Promise.resolve(this.#listShops((row) => isPubkeyCredit(row, key), limit));
  }

  /**
   * Newest-first live replies for `accountId`, capped at `limit`.
   *
   * @param accountId - Author account id.
   * @param limit - Maximum rows.
   * @returns Reply row copies.
   */
  listRepliesByAccount(accountId: string, limit: number): Promise<MessageRow[]> {
    const replies = this.#rows
      .filter(
        (row) => row.parentId !== null && row.deletedAt === null && row.accountId === accountId,
      )
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      })
      .slice(0, limit)
      .map((row) => this.#withListedMedia(row));
    return Promise.resolve(replies);
  }

  /**
   * Newest-first live replies for an external pubkey, capped at `limit`.
   * Empty when the pubkey is not a recorded zapper.
   *
   * @param pubkey - External author pubkey (compared case-insensitively).
   * @param limit - Maximum rows.
   * @returns Reply row copies.
   */
  listRepliesByPubkey(pubkey: string, limit: number): Promise<MessageRow[]> {
    const key = pubkey.toLowerCase();
    if (!this.#zappers.has(key)) {
      return Promise.resolve([]);
    }
    const replies = this.#rows
      .filter(
        (row) =>
          row.parentId !== null &&
          row.deletedAt === null &&
          row.accountId === null &&
          row.authorPubkey !== null &&
          row.authorPubkey.toLowerCase() === key,
      )
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      })
      .slice(0, limit)
      .map((row) => this.#withListedMedia(row));
    return Promise.resolve(replies);
  }

  /**
   * Return a copy of the photo for `id`, or `null`.
   *
   * @param id - Message id.
   * @returns Photo copy or `null`.
   */
  getPhoto(id: string): Promise<ForumPhoto | null> {
    const photo = this.#photos.get(id);
    return Promise.resolve(photo === undefined ? null : copyPhoto(photo));
  }

  /**
   * Load one extra still (indices 1–9) for a message id.
   *
   * @param id - Message id.
   * @param index - Extra index (1–9). Values outside that range return `null`.
   * @returns A copy of the extra photo, or `null` when missing / out of range.
   */
  async getExtraPhoto(id: string, index: number): Promise<ForumPhoto | null> {
    if (index < 1 || index > 9) {
      return null;
    }
    const list = this.#extraPhotos.get(id);
    const photo = list?.[index - 1];
    return photo === undefined ? null : copyPhoto(photo);
  }

  /**
   * Extra stills for a message id, ordered by index ascending.
   *
   * @param id - Message id.
   * @returns Copies of extras (length 0–9). Empty when none.
   */
  async listExtraPhotos(id: string): Promise<ForumPhoto[]> {
    return (this.#extraPhotos.get(id) ?? []).map(copyPhoto);
  }

  /**
   * Content types of photo 0 and of the extra stills for `id`, without
   * copying any bytes. Same rule as {@link PostgresMessageStore.getPhotoContentTypes}:
   * an unrecognized type is left out and each extra keeps its stored index
   * (its list position plus one).
   *
   * @param id - Message id.
   * @returns `photo` (`null` when none / bad type) and `extras` with their
   *   index, in index order.
   */
  getPhotoContentTypes(
    id: string,
  ): Promise<{ photo: ForumPhotoContentType | null; extras: IndexedForumPhotoType[] }> {
    const { photo, extras } = this.#knownStills(id);
    return Promise.resolve({
      photo: photo?.contentType ?? null,
      extras: extras.map(({ index, photo: still }) => ({ index, contentType: still.contentType })),
    });
  }

  /**
   * Photo 0 and the extra stills for `id`, copied in one synchronous step,
   * so no other call can swap the set between the two. Same rule as
   * {@link PostgresMessageStore.getPhotoSet}: an unrecognized type is left
   * out and each extra keeps its stored index (its list position plus one).
   *
   * @param id - Message id.
   * @returns `photo` copy (`null` when none / bad type) and `extras` copies
   *   with their index, in index order.
   */
  getPhotoSet(id: string): Promise<{ photo: ForumPhoto | null; extras: IndexedForumPhoto[] }> {
    const { photo, extras } = this.#knownStills(id);
    return Promise.resolve({
      photo: photo === null ? null : copyPhoto(photo),
      extras: extras.map(({ index, photo: still }) => ({ index, photo: copyPhoto(still) })),
    });
  }

  /** Stored stills of `id` with a recognized type (not copied), extras with their index. */
  #knownStills(id: string): StillSet {
    const photo = this.#photos.get(id);
    const extras: IndexedForumPhoto[] = [];
    for (const [position, still] of (this.#extraPhotos.get(id) ?? []).entries()) {
      if (FORUM_PHOTO_TYPES.has(still.contentType)) {
        extras.push({ index: position + 1, photo: still });
      }
    }
    return {
      photo: photo !== undefined && FORUM_PHOTO_TYPES.has(photo.contentType) ? photo : null,
      extras,
    };
  }

  getById(id: string): Promise<MessageRow | undefined> {
    const row = this.#rows.find((item) => item.id === id);
    return Promise.resolve(row === undefined ? undefined : this.#withListedMedia(row));
  }

  getByIds(ids: readonly string[]): Promise<MessageRow[]> {
    const wanted = new Set(ids);
    return Promise.resolve(
      this.#rows.filter((row) => wanted.has(row.id)).map((row) => this.#withListedMedia(row)),
    );
  }

  getByEventId(eventId: string): Promise<MessageRow | undefined> {
    const row = this.#rows.find((item) => item.eventId === eventId);
    return Promise.resolve(row === undefined ? undefined : copyRow(row));
  }

  claimUnsigned(limit: number, nowMs: number, leaseMs: number): Promise<MessageRow[]> {
    return Promise.resolve(
      this.#claim(
        (row) => {
          if (row.deletedAt !== null) {
            return false;
          }
          if (row.eventId !== null || row.nostrPublishState !== 'pending') {
            return false;
          }
          // Damus inbound already has eventId; member replies wait for parent eventId.
          if (row.parentId !== null) {
            const parent = this.#rows.find((item) => item.id === row.parentId);
            if (parent === undefined || parent.eventId === null) {
              return false;
            }
          }
          // Skip Damus-only rows without an account (nothing to sign with).
          if (row.accountId === null) {
            return false;
          }
          return true;
        },
        limit,
        nowMs,
        leaseMs,
      ),
    );
  }

  claimUnpublished(limit: number, nowMs: number, leaseMs: number): Promise<MessageRow[]> {
    return Promise.resolve(
      this.#claim(
        (row) =>
          row.deletedAt === null && row.eventId !== null && row.nostrPublishState === 'pending',
        limit,
        nowMs,
        leaseMs,
      ),
    );
  }

  listPendingSigned(limit: number): Promise<MessageRow[]> {
    const rows = this.#rows
      .filter(
        (row) =>
          row.deletedAt === null &&
          row.parentId === null &&
          row.eventId !== null &&
          row.nostrPublishState === 'pending' &&
          pendingKind1LacksBitcoinTag(row.nostrEvent),
      )
      .sort((left, right) => {
        const byTime = left.createdAt.getTime() - right.createdAt.getTime();
        return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
      })
      .slice(0, limit)
      .map((row) => copyRow(row));
    return Promise.resolve(rows);
  }

  clearSignedEvent(id: string, expectedEventId: string | null): Promise<void> {
    const row = this.#rows.find((item) => item.id === id);
    if (
      row !== undefined &&
      row.nostrPublishState === 'pending' &&
      row.eventId === expectedEventId &&
      !this.#rows.some((child) => child.parentId === id)
    ) {
      row.eventId = null;
      row.nostrEvent = null;
      row.claimedUntil = null;
    }
    return Promise.resolve();
  }

  listSignedMissingPhoto(limit: number): Promise<MessageRow[]> {
    const rows = this.#rows
      .filter(
        (row) =>
          row.deletedAt === null &&
          row.parentId === null &&
          row.eventId !== null &&
          row.hasPhoto &&
          row.hasVideo !== true &&
          row.sats === 0 &&
          row.nostrPublishState === 'published' &&
          row.nostrAttempts < MAX_PUBLISH_ATTEMPTS &&
          !this.#rows.some((child) => child.parentId === row.id) &&
          kind1MissingPhotoUrl(row.nostrEvent, row.id),
      )
      .sort((left, right) => {
        const byTime = left.createdAt.getTime() - right.createdAt.getTime();
        return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
      })
      .slice(0, limit)
      .map((row) => copyRow(row));
    return Promise.resolve(rows);
  }

  listSignedMissingVideo(limit: number): Promise<MessageRow[]> {
    const rows = this.#rows
      .filter(
        (row) =>
          row.deletedAt === null &&
          row.parentId === null &&
          row.eventId !== null &&
          row.hasVideo === true &&
          row.videoContentType !== null &&
          row.videoContentType !== undefined &&
          row.sats === 0 &&
          row.nostrPublishState === 'published' &&
          row.nostrAttempts < MAX_PUBLISH_ATTEMPTS &&
          !this.#rows.some((child) => child.parentId === row.id) &&
          kind1MissingVideoUrl(row.nostrEvent, row.id),
      )
      .sort((left, right) => {
        const byTime = left.createdAt.getTime() - right.createdAt.getTime();
        return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
      })
      .slice(0, limit)
      .map((row) => copyRow(row));
    return Promise.resolve(rows);
  }

  listSignedMissingHashtags(
    limit: number,
    extraHashtagsByAccountId?: ReadonlyMap<string, readonly string[]>,
    excludeIds?: ReadonlySet<string>,
  ): Promise<MessageRow[]> {
    const rows = this.#rows
      .filter(
        (row) =>
          row.deletedAt === null &&
          row.parentId === null &&
          row.eventId !== null &&
          row.sats === 0 &&
          row.nostrPublishState === 'published' &&
          row.nostrAttempts < MAX_PUBLISH_ATTEMPTS &&
          !this.#rows.some((child) => child.parentId === row.id) &&
          (excludeIds === undefined || excludeIds.size === 0 || !excludeIds.has(row.id)) &&
          kind1MissingHashtags(
            row.nostrEvent,
            extraHashtagsByAccountId?.get(row.accountId ?? '') ?? [],
          ),
      )
      .sort((left, right) => {
        const byTime = left.createdAt.getTime() - right.createdAt.getTime();
        return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
      })
      .slice(0, limit)
      .map((row) => copyRow(row));
    return Promise.resolve(rows);
  }

  resetSignedEvent(id: string, expectedEventId: string | null): Promise<void> {
    const row = this.#rows.find((item) => item.id === id);
    if (
      row !== undefined &&
      row.eventId === expectedEventId &&
      row.sats === 0 &&
      !this.#rows.some((child) => child.parentId === id)
    ) {
      row.eventId = null;
      row.nostrEvent = null;
      row.claimedUntil = null;
      row.nostrPublishState = 'pending';
      row.nostrAttempts += 1;
      row.nostrFirstAttemptAt = row.nostrFirstAttemptAt ?? Date.now();
      row.nostrPublishEpoch = null;
    }
    return Promise.resolve();
  }

  updateText(
    id: string,
    text: string,
    edit?: MessageEditRow,
  ): Promise<MessageRow | undefined | string> {
    const row = this.#rows.find((item) => item.id === id);
    if (row === undefined || row.deletedAt !== null) {
      return Promise.resolve(undefined);
    }
    const problem = shopPairProblem(text, row.place);
    if (problem !== null) {
      return Promise.resolve(problem);
    }
    const changed = row.text !== text;
    row.text = text;
    if (edit !== undefined && changed) {
      this.#edits.push(copyEdit(edit));
    }
    return Promise.resolve(copyRow(row));
  }

  updatePhoto(id: string, photo: ForumPhoto | null): Promise<MessageRow | undefined> {
    const row = this.#rows.find((item) => item.id === id);
    if (row === undefined) {
      return Promise.resolve(undefined);
    }
    const before = this.#knownStills(id);
    if (photo === null) {
      this.#photos.delete(id);
      row.hasPhoto = false;
    } else {
      this.#photos.set(id, copyPhoto(photo));
      row.hasPhoto = true;
    }
    this.#notePhotoWrite(id, before);
    const extras = this.#extraPhotos.get(id) ?? [];
    const hasPhoto0 = this.#photos.has(id);
    row.photoCount = (hasPhoto0 ? 1 : 0) + extras.length;
    row.photoTakenAts = [
      ...(hasPhoto0 ? [typeof photo?.takenAt === 'string' ? photo.takenAt : null] : []),
      ...extras.map((item) => (typeof item.takenAt === 'string' ? item.takenAt : null)),
    ];
    return Promise.resolve(copyRow(row));
  }

  replacePhotos(id: string, photos: readonly ForumPhoto[]): Promise<MessageRow | undefined> {
    const row = this.#rows.find((item) => item.id === id);
    if (row === undefined) {
      return Promise.resolve(undefined);
    }
    const kept = photos.slice(0, 10);
    const first = kept[0];
    const nextPrimary = first === undefined ? undefined : copyPhoto(first);
    const nextExtras = kept.slice(1).map((item) => copyPhoto(item));
    const before = this.#knownStills(id);
    if (nextPrimary === undefined) {
      this.#photos.delete(id);
      row.hasPhoto = false;
    } else {
      this.#photos.set(id, nextPrimary);
      row.hasPhoto = true;
    }
    if (nextExtras.length > 0) {
      this.#extraPhotos.set(id, nextExtras);
    } else {
      this.#extraPhotos.delete(id);
    }
    this.#notePhotoWrite(id, before);
    const storedExtras = this.#extraPhotos.get(id) ?? [];
    row.photoCount = (first !== undefined ? 1 : 0) + storedExtras.length;
    row.photoTakenAts = [
      ...(first !== undefined ? [typeof first.takenAt === 'string' ? first.takenAt : null] : []),
      ...storedExtras.map((item) => (typeof item.takenAt === 'string' ? item.takenAt : null)),
    ];
    return Promise.resolve(copyRow(row));
  }

  updateSignedEvent(
    id: string,
    eventId: string,
    nostrEvent: Record<string, unknown>,
  ): Promise<boolean> {
    if (this.#rows.some((row) => row.eventId === eventId && row.id !== id)) {
      return Promise.resolve(false);
    }
    const row = this.#rows.find((item) => item.id === id);
    if (row === undefined) {
      return Promise.resolve(false);
    }
    row.eventId = eventId;
    row.nostrEvent = { ...nostrEvent };
    return Promise.resolve(true);
  }

  updatePublishState(id: string, state: NostrPublishState, epoch: string | null): Promise<void> {
    const row = this.#rows.find((item) => item.id === id);
    if (row !== undefined) {
      row.nostrPublishState = state;
      row.nostrPublishEpoch = epoch;
    }
    return Promise.resolve();
  }

  addSats(id: string, extraSats: number, delta: FiatAmounts | null): Promise<void> {
    const row = this.#rows.find((item) => item.id === id);
    if (row !== undefined) {
      row.amountUsd = foldFiatColumn(row.amountUsd, delta?.usd ?? null, extraSats);
      row.amountChf = foldFiatColumn(row.amountChf, delta?.chf ?? null, extraSats);
      row.amountEur = foldFiatColumn(row.amountEur, delta?.eur ?? null, extraSats);
      row.amountPhp = foldFiatColumn(row.amountPhp, delta?.php ?? null, extraSats);
      row.sats += extraSats;
      if (row.goalRepayable === true && row.goalFundedAt === null && goalReached(row)) {
        row.goalFundedAt = new Date();
      }
    }
    return Promise.resolve();
  }

  addReceivedSats(id: string, extraSats: number, delta: FiatAmounts | null): Promise<void> {
    const row = this.#rows.find((item) => item.id === id);
    if (row !== undefined) {
      row.receivedAmountUsd = foldFiatColumn(row.receivedAmountUsd, delta?.usd ?? null, extraSats);
      row.receivedAmountChf = foldFiatColumn(row.receivedAmountChf, delta?.chf ?? null, extraSats);
      row.receivedAmountEur = foldFiatColumn(row.receivedAmountEur, delta?.eur ?? null, extraSats);
      row.receivedAmountPhp = foldFiatColumn(row.receivedAmountPhp, delta?.php ?? null, extraSats);
      /* v8 ignore next -- copyRow already stored a number */
      row.receivedSats = (row.receivedSats ?? 0) + extraSats;
    }
    return Promise.resolve();
  }

  /**
   * Sum of zap sats per 21.gifts payer of one note.
   *
   * Each receipt adds the fiat of its oldest indexed ingest line on the same
   * note, the amount fixed when it was paid. A later ingest does not replace
   * it. A missing line or a null column stays null.
   *
   * @param messageId - Forum note.
   * @returns Positive contributions. External payers without an account are omitted.
   */
  listCreditPayers(messageId: string): Promise<
    {
      accountId: string;
      sats: number;
      usd: string | null;
      chf: string | null;
      eur: string | null;
      php: string | null;
    }[]
  > {
    const totals = new Map<
      string,
      {
        sats: number;
        usd: bigint | null;
        chf: bigint | null;
        eur: bigint | null;
        php: bigint | null;
      }
    >();
    const freezeAt = this.#creditFreezeAt.get(messageId) ?? null;
    for (const [eventId, receipt] of this.#receipts) {
      if (
        receipt.messageId !== messageId ||
        receipt.payerAccountId === null ||
        !receiptCountsTowardCredit(receipt.recordedAt, freezeAt)
      ) {
        continue;
      }
      const ingest = this.#oldestIndexedIngest(eventId, messageId);
      const current = totals.get(receipt.payerAccountId) ?? {
        sats: 0,
        usd: null,
        chf: null,
        eur: null,
        php: null,
      };
      current.sats += receipt.sats;
      current.usd = addPayerCents(current.usd, ingest?.amountUsd);
      current.chf = addPayerCents(current.chf, ingest?.amountChf);
      current.eur = addPayerCents(current.eur, ingest?.amountEur);
      current.php = addPayerCents(current.php, ingest?.amountPhp);
      totals.set(receipt.payerAccountId, current);
    }
    const snapshot = this.#creditPayerSnapshots.get(messageId);
    return Promise.resolve(
      [...totals.entries()].map(([accountId, total]) => {
        const frozen = snapshot?.unitsByAccount.get(accountId);
        const frozenAmount = snapshot === undefined ? null : storedAmountFromCents(frozen ?? 0n);
        return {
          accountId,
          sats: total.sats,
          usd:
            snapshot?.currency === 'USD'
              ? frozenAmount
              : total.usd === null
                ? null
                : centsToAmount(total.usd),
          chf:
            snapshot?.currency === 'CHF'
              ? frozenAmount
              : total.chf === null
                ? null
                : centsToAmount(total.chf),
          eur:
            snapshot?.currency === 'EUR'
              ? frozenAmount
              : total.eur === null
                ? null
                : centsToAmount(total.eur),
          php:
            snapshot?.currency === 'PHP'
              ? frozenAmount
              : total.php === null
                ? null
                : centsToAmount(total.php),
        };
      }),
    );
  }

  previewCreditPayerSnapshot(
    messageId: string,
    currency: 'USD' | 'CHF' | 'EUR' | 'PHP',
    through?: Date | 'closed',
    includeUnassigned = false,
  ): Promise<CreditPayerSnapshotPreview[]> {
    const totals = new Map<string, { sats: number; units: bigint }>();
    const boundary =
      through === 'closed'
        ? this.#rows.find((row) => row.id === messageId)?.goalClosedAt?.getTime()
        : through?.getTime();
    for (const [eventId, receipt] of this.#receipts) {
      if (
        receipt.messageId !== messageId ||
        (receipt.payerAccountId === null && !includeUnassigned) ||
        (boundary !== undefined && receipt.recordedAt.getTime() > boundary)
      ) {
        continue;
      }
      const ingest = this.#oldestIndexedIngest(eventId, messageId);
      const amount =
        currency === 'USD'
          ? ingest === undefined
            ? receipt.fiat?.usd
            : ingest.amountUsd
          : currency === 'CHF'
            ? ingest === undefined
              ? receipt.fiat?.chf
              : ingest.amountChf
            : currency === 'EUR'
              ? ingest === undefined
                ? receipt.fiat?.eur
                : ingest.amountEur
              : ingest === undefined
                ? receipt.fiat?.php
                : ingest.amountPhp;
      const units = amount === null || amount === undefined ? null : fiatAmountToCents(amount);
      const accountId = receipt.payerAccountId ?? '';
      const current = totals.get(accountId) ?? { sats: 0, units: 0n };
      current.sats += receipt.sats;
      current.units += units ?? 0n;
      totals.set(accountId, current);
    }
    return Promise.resolve(
      [...totals.entries()].map(([accountId, total]) => ({ accountId, ...total })),
    );
  }

  sumUnassignedCreditSats(
    messageId: string,
    includeAfterFunding = false,
    through?: 'closed',
  ): Promise<number> {
    const freezeAt = this.#creditFreezeAt.get(messageId) ?? null;
    const boundary =
      through === 'closed'
        ? this.#rows.find((row) => row.id === messageId)?.goalClosedAt?.getTime()
        : undefined;
    let sats = 0;
    for (const receipt of this.#receipts.values()) {
      if (
        receipt.messageId === messageId &&
        receipt.payerAccountId === null &&
        (includeAfterFunding || receiptCountsTowardCredit(receipt.recordedAt, freezeAt)) &&
        (boundary === undefined || receipt.recordedAt.getTime() <= boundary)
      ) {
        sats += receipt.sats;
      }
    }
    return Promise.resolve(sats);
  }

  listRepayments(
    messageId: string,
  ): Promise<{ dayIndex: number; recipientAccountId: string; dueSats: number; paidAt: Date }[]> {
    return Promise.resolve(
      this.#repayments
        .filter((row) => row.messageId === messageId)
        .map((row) => ({
          dayIndex: row.dayIndex,
          recipientAccountId: row.recipientAccountId,
          dueSats: row.dueSats,
          paidAt: new Date(row.paidAt.getTime()),
        })),
    );
  }

  listLoanLedger(accountId: string): Promise<LoanLedgerMovement[]> {
    const out: LoanLedgerMovement[] = [];
    for (const [eventId, receipt] of this.#receipts) {
      const message = this.#rows.find((row) => row.id === receipt.messageId);
      if (message === undefined || message.goalRepayable !== true) {
        continue;
      }
      if (receipt.payerAccountId === null) {
        continue;
      }
      const freezeAt = this.#creditFreezeAt.get(receipt.messageId) ?? null;
      if (!receiptCountsTowardCredit(receipt.recordedAt, freezeAt)) {
        continue;
      }
      const owed = message.accountId === accountId;
      const credit = receipt.payerAccountId === accountId;
      if (!owed && !credit) {
        continue;
      }
      const payerSnapshot = this.#creditPayerSnapshots.get(receipt.messageId);
      if (
        message.goalDebtFrozen === true &&
        (payerSnapshot?.unitsByAccount.get(receipt.payerAccountId) ?? 0n) <= 0n
      ) {
        continue;
      }
      const ingest = this.#oldestIndexedIngest(eventId, receipt.messageId);
      out.push({
        at: new Date(receipt.recordedAt.getTime()),
        sats: receipt.sats,
        owed,
        credit,
        kind: 'grant',
        amountUsd: ingest?.amountUsd ?? null,
        amountChf: ingest?.amountChf ?? null,
        amountEur: ingest?.amountEur ?? null,
        amountPhp: ingest?.amountPhp ?? null,
      });
    }
    for (const repayment of this.#repayments) {
      const message = this.#rows.find((row) => row.id === repayment.messageId);
      if (message === undefined) {
        continue;
      }
      const owed = message.accountId === accountId;
      const credit = repayment.recipientAccountId === accountId;
      if (!owed && !credit) {
        continue;
      }
      out.push({
        at: new Date(repayment.paidAt.getTime()),
        sats: repayment.dueSats,
        owed,
        credit,
        kind: 'repayment',
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      });
    }
    for (const part of this.#repaymentParts) {
      const message = this.#rows.find((row) => row.id === part.messageId);
      if (message === undefined) {
        continue;
      }
      const owed = message.accountId === accountId;
      const credit = part.recipientAccountId === accountId;
      if (!owed && !credit) {
        continue;
      }
      out.push({
        at: new Date(part.paidAt.getTime()),
        sats: part.sats,
        owed,
        credit,
        kind: 'repayment',
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      });
    }
    return Promise.resolve(out);
  }

  async markRepaymentPaid(row: {
    messageId: string;
    dayIndex: number;
    recipientAccountId: string;
    dueSats: number;
    paidAt: Date;
  }): Promise<void> {
    await this.withRepaymentLock(row.messageId, row.dayIndex, row.recipientAccountId, () =>
      this.#markRepaymentPaidUnlocked(row),
    );
  }

  #markRepaymentPaidUnlocked(row: {
    messageId: string;
    dayIndex: number;
    recipientAccountId: string;
    dueSats: number;
    paidAt: Date;
  }): Promise<boolean> {
    const existing = this.#repayments.find(
      (item) =>
        item.messageId === row.messageId &&
        item.dayIndex === row.dayIndex &&
        item.recipientAccountId === row.recipientAccountId,
    );
    if (existing !== undefined) {
      return Promise.resolve(existing.dueSats === row.dueSats);
    }
    if (
      this.#repaymentParts.some(
        (part) =>
          part.messageId === row.messageId &&
          part.dayIndex === row.dayIndex &&
          part.recipientAccountId === row.recipientAccountId,
      )
    ) {
      return Promise.resolve(false);
    }
    this.#repayments.push({
      messageId: row.messageId,
      dayIndex: row.dayIndex,
      recipientAccountId: row.recipientAccountId,
      dueSats: row.dueSats,
      paidAt: new Date(row.paidAt.getTime()),
    });
    return Promise.resolve(true);
  }

  listRepaymentParts(messageId: string): Promise<RepaymentPartRow[]> {
    return Promise.resolve(
      this.#repaymentParts
        .filter((row) => row.messageId === messageId)
        .sort(
          (a, b) =>
            a.dayIndex - b.dayIndex ||
            a.recipientAccountId.localeCompare(b.recipientAccountId) ||
            a.partIndex - b.partIndex,
        )
        .map((row) => ({ ...row, paidAt: new Date((row.paidAt as Date).getTime()) })),
    );
  }

  async withMessageLock<T>(
    messageId: string,
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T> {
    const key = advisoryLockKey(messageId);
    const previous = this.#messageLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.#messageLocks.set(key, tail);
    await previous;
    try {
      return await run(this);
    } finally {
      release();
      if (this.#messageLocks.get(key) === tail) {
        this.#messageLocks.delete(key);
      }
    }
  }

  async withAccountLocks<T>(
    accountIds: readonly string[],
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T> {
    const keys = [...new Set(accountIds.map(advisoryLockKey))].sort();
    const releases: Array<() => void> = [];
    try {
      for (const key of keys) {
        const previous = this.#accountLocks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const tail = previous.then(() => gate);
        this.#accountLocks.set(key, tail);
        await previous;
        releases.push(() => {
          release();
          if (this.#accountLocks.get(key) === tail) {
            this.#accountLocks.delete(key);
          }
        });
      }
      return await run(this);
    } finally {
      for (const release of releases.reverse()) {
        release();
      }
    }
  }

  withRepaymentLock<T>(
    messageId: string,
    _dayIndex: number,
    _recipientAccountId: string,
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T> {
    return this.withMessageLock(messageId, run);
  }

  async markRepaymentPartPaid(
    row: RepaymentPartRow & { paidAt: Date; shareUnits: bigint },
  ): Promise<RepaymentPartRow | undefined> {
    return this.withRepaymentLock(row.messageId, row.dayIndex, row.recipientAccountId, () =>
      this.#markRepaymentPartPaidUnlocked(row),
    );
  }

  #markRepaymentPartPaidUnlocked(
    row: RepaymentPartRow & { paidAt: Date; shareUnits: bigint },
  ): Promise<RepaymentPartRow | undefined> {
    if (
      this.#repayments.some(
        (item) =>
          item.messageId === row.messageId &&
          item.dayIndex === row.dayIndex &&
          item.recipientAccountId === row.recipientAccountId,
      )
    ) {
      return Promise.resolve(undefined);
    }
    const sameShare = this.#repaymentParts.filter(
      (item) =>
        item.messageId === row.messageId &&
        item.dayIndex === row.dayIndex &&
        item.recipientAccountId === row.recipientAccountId,
    );
    const existing = sameShare.find((item) => item.partIndex === row.partIndex);
    if (existing !== undefined) {
      return Promise.resolve(
        existing.units === row.units && existing.sats === row.sats
          ? { ...existing, paidAt: new Date(existing.paidAt.getTime()) }
          : undefined,
      );
    }
    const paidBefore = sameShare.reduce((sum, item) => sum + item.units, 0n);
    if (row.units <= 0n || paidBefore + row.units > row.shareUnits) {
      return Promise.resolve(undefined);
    }
    const stored = { ...row, paidAt: new Date(row.paidAt.getTime()) };
    this.#repaymentParts.push(stored);
    return Promise.resolve({ ...stored, paidAt: new Date(stored.paidAt.getTime()) });
  }

  isClaimOnlyRepaymentInvoice(
    paymentHash: string | null,
    identity: RepaymentInvoiceIdentity,
  ): Promise<boolean> {
    if (paymentHash === null || !this.#zapPayments.has(paymentHash.toLowerCase())) {
      return Promise.resolve(false);
    }
    if (identity.kind === 'legacy') {
      return Promise.resolve(
        !this.#repayments.some(
          (row) =>
            row.messageId === identity.messageId &&
            row.dayIndex === identity.dayIndex &&
            row.recipientAccountId === identity.recipientAccountId,
        ),
      );
    }
    return Promise.resolve(
      !this.#repaymentParts.some(
        (row) =>
          row.messageId === identity.messageId &&
          row.dayIndex === identity.dayIndex &&
          row.recipientAccountId === identity.recipientAccountId &&
          row.partIndex === identity.partIndex &&
          row.units === identity.units &&
          row.sats === identity.sats,
      ),
    );
  }

  settleRepaymentPayment(
    paymentHash: string,
    receiptEventId: string,
    claimedAt: Date,
    settlement: RepaymentSettlement,
    requireExactPartSats = false,
  ): Promise<boolean> {
    return this.withMessageLock(settlement.messageId, (locked) =>
      locked.settleRepaymentPaymentLocked(
        paymentHash,
        receiptEventId,
        claimedAt,
        settlement,
        requireExactPartSats,
      ),
    );
  }

  async settleRepaymentPaymentLocked(
    paymentHash: string,
    receiptEventId: string,
    claimedAt: Date,
    settlement: RepaymentSettlement,
    requireExactPartSats = false,
  ): Promise<boolean> {
    if (
      settlement.kind === 'part' &&
      requireExactPartSats &&
      settlement.sats !== Number(settlement.units)
    ) {
      return false;
    }
    const claim = await this.#claimZapPayment(paymentHash, receiptEventId, claimedAt);
    if (claim === 'conflict') {
      return false;
    }
    if (settlement.kind === 'legacy') {
      const stored = await this.#markRepaymentPaidUnlocked(settlement);
      if (!stored) {
        if (
          claim === 'existing' &&
          !(await this.isClaimOnlyRepaymentInvoice(
            paymentHash,
            repaymentInvoiceIdentity(settlement),
          ))
        ) {
          return true;
        }
        if (claim === 'inserted') {
          this.#zapPayments.delete(paymentHash.toLowerCase());
        }
        logEvent('repayment.settlement.conflict', {
          messageId: settlement.messageId,
          dayIndex: settlement.dayIndex,
        });
        return false;
      }
    } else {
      const stored = await this.#markRepaymentPartPaidUnlocked(settlement);
      if (stored === undefined) {
        if (claim === 'inserted') {
          this.#zapPayments.delete(paymentHash.toLowerCase());
        }
        logEvent('repayment.settlement.conflict', {
          messageId: settlement.messageId,
          dayIndex: settlement.dayIndex,
          partIndex: settlement.partIndex,
        });
        return false;
      }
    }
    return true;
  }

  async closeCredit(
    messageId: string,
    at: Date,
    alreadyLocked = false,
  ): Promise<{ fundedAt: Date; closedAt: Date } | undefined> {
    if (alreadyLocked) {
      return this.#closeCreditUnlocked(messageId, at);
    }
    return this.withMessageLock(messageId, () => this.#closeCreditUnlocked(messageId, at));
  }

  async #closeCreditUnlocked(
    messageId: string,
    at: Date,
  ): Promise<{ fundedAt: Date; closedAt: Date } | undefined> {
    const row = this.#rows.find((item) => item.id === messageId);
    if (row === undefined || row.goalRepayable !== true || row.goalTermDays === null) {
      return undefined;
    }
    const currency = row.goalCurrency;
    const freezesDebt =
      row.goalFundedAt === null &&
      (currency === 'USD' || currency === 'CHF' || currency === 'EUR' || currency === 'PHP');
    if (freezesDebt && !this.#creditPayerSnapshots.has(messageId)) {
      const preview = await this.previewCreditPayerSnapshot(messageId, currency, at);
      const unitsByAccount = new Map(preview.map((payer) => [payer.accountId, payer.units]));
      this.#creditPayerSnapshots.set(messageId, {
        currency,
        unitsByAccount,
      });
    }
    row.goalClosedAt ??= new Date(at.getTime());
    row.goalFundedAt ??= new Date(at.getTime());
    row.goalDebtFrozen ||= freezesDebt;
    if (!this.#creditFreezeAt.has(messageId)) {
      this.#creditFreezeAt.set(messageId, row.goalFundedAt.getTime());
    }
    return {
      fundedAt: new Date(row.goalFundedAt.getTime()),
      closedAt: new Date((row.goalClosedAt as Date).getTime()),
    };
  }

  /**
   * Claim a lowercase payment hash once, allowing only its current owner to
   * re-claim it.
   *
   * @param paymentHash - BOLT11 payment hash; stored lowercase.
   * @param receiptEventId - Kind:9735 or synthetic receipt event id.
   * @param at - Claim creation time.
   * @returns `true` for a new or same-owner claim; `false` for another owner.
   */
  claimZapPayment(paymentHash: string, receiptEventId: string, at: Date): Promise<boolean> {
    return this.#claimZapPayment(paymentHash, receiptEventId, at).then(
      (claim) => claim !== 'conflict',
    );
  }

  #claimZapPayment(
    paymentHash: string,
    receiptEventId: string,
    at: Date,
  ): Promise<'inserted' | 'existing' | 'conflict'> {
    const normalizedHash = paymentHash.toLowerCase();
    const existing = this.#zapPayments.get(normalizedHash);
    if (existing !== undefined) {
      return Promise.resolve(existing.receiptEventId === receiptEventId ? 'existing' : 'conflict');
    }
    this.#zapPayments.set(normalizedHash, {
      receiptEventId,
      createdAt: new Date(at.getTime()),
    });
    return Promise.resolve('inserted');
  }

  /**
   * Receipt event id that owns a payment hash claim, without claiming it.
   *
   * @param paymentHash - BOLT11 payment hash (any case).
   * @returns The owning receipt event id, or `undefined` when unclaimed.
   */
  zapPaymentReceiptId(paymentHash: string): Promise<string | undefined> {
    return Promise.resolve(this.#zapPayments.get(paymentHash.toLowerCase())?.receiptEventId);
  }

  async recordZapReceipt(
    receiptEventId: string,
    messageId: string,
    sats: number,
    delta: FiatAmounts | null,
    alreadyLocked = false,
    settlement?: ZapReceiptSettlement,
  ): Promise<boolean> {
    if (alreadyLocked) {
      return this.#recordZapReceiptUnlocked(receiptEventId, messageId, sats, delta, settlement);
    }
    return this.withMessageLock(messageId, () =>
      this.#recordZapReceiptUnlocked(receiptEventId, messageId, sats, delta, settlement),
    );
  }

  async #recordZapReceiptUnlocked(
    receiptEventId: string,
    messageId: string,
    sats: number,
    delta: FiatAmounts | null,
    settlement?: ZapReceiptSettlement,
  ): Promise<boolean> {
    if (this.#receipts.has(receiptEventId)) {
      return false;
    }
    if (settlement?.ingest !== undefined) {
      try {
        await settlement.recordIngest(settlement.ingest);
      } catch (error: unknown) {
        for (const [paymentHash, payment] of this.#zapPayments) {
          if (payment.receiptEventId === receiptEventId) {
            this.#zapPayments.delete(paymentHash);
          }
        }
        throw new ZapIngestRecordError(error);
      }
    }
    const at = new Date();
    const before = this.#rows.find((row) => row.id === messageId);
    const fundedBefore = before?.goalFundedAt;
    const wasOpen = fundedBefore === null || fundedBefore === undefined;
    this.#receipts.set(receiptEventId, {
      messageId,
      sats,
      payerAccountId: settlement?.payerAccountId ?? null,
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
      comment: settlement?.comment ?? '',
      suppressGiftReply: settlement?.suppressGiftReply === true,
      recordedAt: at,
      fiat: delta === null ? null : { ...delta },
    });
    if (before !== undefined && before.parentId !== null) {
      await this.addReceivedSats(messageId, sats, delta);
      return true;
    }
    await this.addSats(messageId, sats, delta);
    const after = this.#rows.find((row) => row.id === messageId);
    const fundedAfter = after?.goalFundedAt;
    if (
      wasOpen &&
      fundedAfter !== null &&
      fundedAfter !== undefined &&
      !this.#creditFreezeAt.has(messageId)
    ) {
      this.#creditFreezeAt.set(messageId, at.getTime());
    }
    return true;
  }

  recordInvoiceAttempt(row: MessageInvoiceAttempt): Promise<void> {
    this.#invoiceAttempts.push(copyInvoiceAttempt(row));
    return Promise.resolve();
  }

  /**
   * Count claimed hearts on invoice attempts whose payment hash is in
   * `#zapPayments`. Empty `messageIds` returns before the scan.
   *
   * @param messageIds - Forum message ids to count.
   * @param viewerAccountId - Session account id, or `null` when unsigned.
   * @returns Per-id `{ heartCount, hearted }`. Missing ids have no entry.
   */
  heartStats(
    messageIds: readonly string[],
    viewerAccountId: string | null,
  ): Promise<Map<string, { heartCount: number; hearted: boolean }>> {
    if (messageIds.length === 0) {
      return Promise.resolve(new Map());
    }
    const wanted = new Set(messageIds);
    const stats = new Map<string, { heartCount: number; hearted: boolean }>();
    for (const row of this.#invoiceAttempts) {
      if (row.heart !== true || row.result !== 'ok' || row.paymentHash === null) {
        continue;
      }
      if (!this.#zapPayments.has(row.paymentHash.toLowerCase())) {
        continue;
      }
      if (!wanted.has(row.messageId)) {
        continue;
      }
      const current = stats.get(row.messageId);
      const heartCount = current === undefined ? 1 : current.heartCount + 1;
      const alreadyHearted = current !== undefined && current.hearted;
      const hearted =
        alreadyHearted || (viewerAccountId !== null && row.payerAccountId === viewerAccountId);
      stats.set(row.messageId, { heartCount, hearted });
    }
    return Promise.resolve(stats);
  }

  /**
   * Claimed hearts on one message, newest first. Account identity is filled
   * by the route from the auth store because this store has no account rows.
   *
   * @param messageId - Forum message id.
   * @returns One entry per claimed heart invoice, capped at 200.
   */
  heartSenders(messageId: string): Promise<HeartSender[]> {
    return Promise.resolve(
      this.#invoiceAttempts
        .filter(
          (row) =>
            row.heart === true &&
            row.result === 'ok' &&
            row.paymentHash !== null &&
            row.messageId === messageId &&
            this.#zapPayments.has(row.paymentHash.toLowerCase()),
        )
        .sort((a, b) => {
          const byTime = b.createdAt.getTime() - a.createdAt.getTime();
          return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
        })
        .slice(0, 200)
        .map((row) => {
          // Only a pinned amount is the heart's frozen figure, so an amount
          // refused by the spot check is not public. A heart pinned before
          // that check existed keeps its shown amount.
          const pinned = row.fiatPinned === true;
          return {
            accountId: row.payerAccountId,
            name: null,
            sats: row.amountSats,
            amountUsd: pinned ? (row.amountUsd ?? null) : null,
            amountChf: pinned ? (row.amountChf ?? null) : null,
            amountEur: pinned ? (row.amountEur ?? null) : null,
            amountPhp: pinned ? (row.amountPhp ?? null) : null,
            createdAt: new Date(row.createdAt.getTime()),
          };
        }),
    );
  }

  listInvoiceAttempts(limit: number): Promise<MessageInvoiceAttempt[]> {
    const sorted = [...this.#invoiceAttempts].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(sorted.slice(0, limit).map((row) => copyInvoiceAttempt(row)));
  }

  listRecentOkInvoiceAttempts(since: Date, limit: number): Promise<MessageInvoiceAttempt[]> {
    const sorted = this.#invoiceAttempts
      .filter((row) => row.result === 'ok' && row.createdAt.getTime() >= since.getTime())
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      });
    return Promise.resolve(sorted.slice(0, limit).map((row) => copyInvoiceAttempt(row)));
  }

  recordZapIngest(row: ZapIngestRow): Promise<void> {
    this.#zapIngests.push(copyZapIngest(row));
    return Promise.resolve();
  }

  listZapIngests(limit: number): Promise<ZapIngestRow[]> {
    const sorted = [...this.#zapIngests].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.id.localeCompare(a.id);
    });
    return Promise.resolve(sorted.slice(0, limit).map((row) => copyZapIngest(row)));
  }

  listExtraPhotoMeta(limit: number): Promise<
    Array<{
      messageId: string;
      idx: number;
      photoContentType: string;
      bytes: number;
      photoTakenAt: string | null;
    }>
  > {
    const rows: Array<{
      messageId: string;
      idx: number;
      photoContentType: string;
      bytes: number;
      photoTakenAt: string | null;
    }> = [];
    for (const [messageId, extras] of this.#extraPhotos) {
      extras.forEach((photo, index) => {
        rows.push({
          messageId,
          idx: index + 1,
          photoContentType: photo.contentType,
          bytes: photo.bytes.byteLength,
          photoTakenAt: photo.takenAt ?? null,
        });
      });
    }
    rows.sort((a, b) => {
      const parentA = this.#rows.find((row) => row.id === a.messageId)?.createdAt.getTime();
      const parentB = this.#rows.find((row) => row.id === b.messageId)?.createdAt.getTime();
      if (parentA !== undefined && parentB !== undefined && parentA !== parentB) {
        return parentB - parentA;
      }
      return a.idx - b.idx || a.messageId.localeCompare(b.messageId);
    });
    return Promise.resolve(rows.slice(0, limit));
  }

  listZapReceipts(limit: number): Promise<ZapReceiptDumpRow[]> {
    const rows = [...this.#receipts.entries()]
      .map(([eventId, receipt]) => ({
        eventId,
        messageId: receipt.messageId,
        sats: receipt.sats,
        payerAccountId: receipt.payerAccountId,
        payerPubkey: receipt.payerPubkey,
        zapRequestId: receipt.zapRequestId,
        giftReplyId: receipt.giftReplyId,
        comment: receipt.comment,
      }))
      .sort((a, b) => (a.eventId < b.eventId ? 1 : -1));
    return Promise.resolve(rows.slice(0, limit));
  }

  listZapPayments(
    limit: number,
  ): Promise<Array<{ paymentHash: string; receiptEventId: string; createdAt: string }>> {
    const rows = [...this.#zapPayments.entries()]
      .map(([paymentHash, row]) => ({
        paymentHash,
        receiptEventId: row.receiptEventId,
        createdAt: row.createdAt.toISOString(),
      }))
      .sort((a, b) => {
        const byTime = Date.parse(b.createdAt) - Date.parse(a.createdAt);
        if (byTime !== 0) {
          return byTime;
        }
        return b.paymentHash.localeCompare(a.paymentHash);
      });
    return Promise.resolve(rows.slice(0, limit));
  }

  listInvoiceAttemptsForPayer(payerAccountId: string): Promise<MessageInvoiceAttempt[]> {
    const sorted = this.#invoiceAttempts
      .filter((row) => row.payerAccountId === payerAccountId)
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      });
    return Promise.resolve(sorted.map((row) => copyInvoiceAttempt(row)));
  }

  listInvoiceAttemptsForMessage(messageId: string): Promise<MessageInvoiceAttempt[]> {
    const sorted = this.#invoiceAttempts
      .filter((row) => row.messageId === messageId)
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      });
    return Promise.resolve(sorted.map((row) => copyInvoiceAttempt(row)));
  }

  listIndexedZapIngests(): Promise<ZapIngestRow[]> {
    const sorted = this.#zapIngests
      .filter((row) => row.outcome === 'indexed')
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      });
    return Promise.resolve(sorted.map((row) => copyZapIngest(row)));
  }

  /**
   * Whether `candidate` is strictly newer than `current` (`createdAt` DESC, then
   * `id` DESC via `localeCompare`).
   */
  #isNewerIndexedIngest(candidate: ZapIngestRow, current: ZapIngestRow): boolean {
    const byTime = candidate.createdAt.getTime() - current.createdAt.getTime();
    return byTime > 0 || (byTime === 0 && candidate.id.localeCompare(current.id) > 0);
  }

  /** Newest `indexed` ingest for `receiptId` (`createdAt` DESC, then `id` DESC). */
  #newestIndexedIngest(receiptId: string): ZapIngestRow | undefined {
    let newest: ZapIngestRow | undefined;
    for (const ingest of this.#zapIngests) {
      if (ingest.receiptId !== receiptId || ingest.outcome !== 'indexed') {
        continue;
      }
      if (newest === undefined || this.#isNewerIndexedIngest(ingest, newest)) {
        newest = ingest;
      }
    }
    return newest;
  }

  /**
   * Oldest indexed ingest line of this receipt on the same note
   * (`createdAt` ascending, then `id` ascending). The amount fixed when the
   * payment was recorded. A later ingest does not replace it.
   */
  #oldestIndexedIngest(receiptId: string, messageId: string): ZapIngestRow | undefined {
    let oldest: ZapIngestRow | undefined;
    for (const ingest of this.#zapIngests) {
      if (
        ingest.receiptId !== receiptId ||
        ingest.outcome !== 'indexed' ||
        ingest.messageId !== messageId
      ) {
        continue;
      }
      if (oldest === undefined) {
        oldest = ingest;
        continue;
      }
      const byTime = ingest.createdAt.getTime() - oldest.createdAt.getTime();
      if (byTime < 0 || (byTime === 0 && ingest.id.localeCompare(oldest.id) < 0)) {
        oldest = ingest;
      }
    }
    return oldest;
  }

  listUnattributedIndexedReceipts(
    limit: number,
    before?: { createdAt: Date; eventId: string },
  ): Promise<UnattributedIndexedReceipt[]> {
    const newestByReceiptId = new Map<string, ZapIngestRow>();
    for (const ingest of this.#zapIngests) {
      if (ingest.outcome !== 'indexed') {
        continue;
      }
      const current = newestByReceiptId.get(ingest.receiptId);
      if (current === undefined || this.#isNewerIndexedIngest(ingest, current)) {
        newestByReceiptId.set(ingest.receiptId, ingest);
      }
    }
    const rows: UnattributedIndexedReceipt[] = [];
    for (const ingest of newestByReceiptId.values()) {
      const receipt = this.#receipts.get(ingest.receiptId);
      if (
        receipt === undefined ||
        receipt.payerAccountId !== null ||
        receipt.payerPubkey !== null ||
        receipt.zapRequestId !== null ||
        receipt.giftReplyId !== null
      ) {
        continue;
      }
      rows.push({
        receiptEventId: ingest.receiptId,
        messageId: receipt.messageId,
        sats: receipt.sats,
        createdAt: new Date(ingest.createdAt.getTime()),
        receipt: { ...ingest.receipt },
      });
    }
    rows.sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) {
        return byTime;
      }
      return b.receiptEventId.localeCompare(a.receiptEventId);
    });
    const page =
      before === undefined
        ? rows
        : rows.filter((row) => {
            const byTime = row.createdAt.getTime() - before.createdAt.getTime();
            return (
              byTime < 0 || (byTime === 0 && row.receiptEventId.localeCompare(before.eventId) < 0)
            );
          });
    return Promise.resolve(page.slice(0, limit));
  }

  listAuthoredMessages(accountId: string): Promise<MessageRow[]> {
    const sorted = this.#rows
      .filter((row) => row.accountId === accountId)
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      });
    return Promise.resolve(sorted.map((row) => copyRow(row)));
  }

  listFundedCredits(): Promise<MessageRow[]> {
    const funded = this.#rows.filter(
      (row) =>
        isLiveCreditNote(row) &&
        typeof row.goalTermDays === 'number' &&
        row.goalFundedAt instanceof Date &&
        row.accountId !== null,
    );
    return Promise.resolve(funded.map((row) => copyRow(row)));
  }

  findOkInvoiceByPaymentHash(paymentHash: string): Promise<MessageInvoiceAttempt | undefined> {
    return Promise.resolve(
      newestOkInvoice(this.#invoiceAttempts, (row) => row.paymentHash === paymentHash),
    );
  }

  findOkInvoiceByDescription(
    messageId: string,
    description: string,
  ): Promise<MessageInvoiceAttempt | undefined> {
    return Promise.resolve(
      newestOkInvoice(
        this.#invoiceAttempts,
        (row) => row.messageId === messageId && row.description === description && row.pr !== null,
      ),
    );
  }

  findOkInvoiceByPr(pr: string): Promise<MessageInvoiceAttempt | undefined> {
    return Promise.resolve(newestOkInvoice(this.#invoiceAttempts, (row) => row.pr === pr));
  }

  listOpenConversationZapEventIds(): Promise<
    ReadonlyArray<{ eventId: string; conversationMessageId: string }>
  > {
    const listed: { eventId: string; conversationMessageId: string }[] = [];
    for (const row of this.#invoiceAttempts) {
      if (
        row.result !== 'ok' ||
        row.conversationId === undefined ||
        row.conversationId === null ||
        row.conversationMessageId === undefined ||
        row.conversationMessageId === null
      ) {
        continue;
      }
      const eventId = zapRequestEventId(row.zapRequest);
      if (eventId === null) {
        continue;
      }
      listed.push({ eventId, conversationMessageId: row.conversationMessageId });
    }
    return Promise.resolve(listed);
  }

  attributeZapReceipt(
    receiptEventId: string,
    attribution: { payerPubkey: string; zapRequestId: string; comment: string },
  ): Promise<boolean> {
    const receipt = this.#receipts.get(receiptEventId);
    if (receipt === undefined) {
      return Promise.resolve(false);
    }
    if (receipt.zapRequestId !== null && receipt.zapRequestId !== attribution.zapRequestId) {
      return Promise.resolve(false);
    }
    for (const [otherId, other] of this.#receipts) {
      if (otherId !== receiptEventId && other.zapRequestId === attribution.zapRequestId) {
        return Promise.resolve(false);
      }
    }
    receipt.payerPubkey = attribution.payerPubkey.toLowerCase();
    receipt.zapRequestId = attribution.zapRequestId;
    receipt.comment = attribution.comment;
    return Promise.resolve(true);
  }

  recordZapper(pubkey: string, receiptEventId: string, at: Date): Promise<void> {
    const key = pubkey.toLowerCase();
    if (!this.#zappers.has(key)) {
      this.#zappers.set(key, { pubkey: key, receiptEventId, createdAt: new Date(at.getTime()) });
    }
    return Promise.resolve();
  }

  listZapperPubkeys(): Promise<string[]> {
    return Promise.resolve([...this.#zappers.keys()]);
  }

  /**
   * Whether one external pubkey is a recorded zapper (has the read-visibility entitlement).
   *
   * @param pubkey - External author pubkey, compared case-insensitively.
   * @returns `true` when a zapper entitlement row exists for that pubkey.
   */
  isZapperPubkey(pubkey: string): Promise<boolean> {
    return Promise.resolve(this.#zappers.has(pubkey.toLowerCase()));
  }

  listZappers(limit: number): Promise<NostrZapperRow[]> {
    return Promise.resolve(
      [...this.#zappers.values()]
        .sort((a, b) => {
          const byTime = b.createdAt.getTime() - a.createdAt.getTime();
          if (byTime !== 0) {
            return byTime;
          }
          return b.pubkey.localeCompare(a.pubkey);
        })
        .slice(0, limit)
        .map((row) => ({ ...row, createdAt: new Date(row.createdAt.getTime()) })),
    );
  }

  blockPubkeyAndHideRows(
    pubkey: string,
    at: Date,
    byAccountId: string,
    messageId: string,
  ): Promise<number> {
    const key = pubkey.toLowerCase();
    if (!this.#blockedPubkeys.has(key)) {
      this.#blockedPubkeys.set(key, {
        pubkey: key,
        blockedAt: new Date(at.getTime()),
        blockedBy: byAccountId,
        messageId,
      });
    }
    let hidden = 0;
    for (const row of this.#rows) {
      if (
        row.deletedAt === null &&
        row.accountId === null &&
        row.authorPubkey?.toLowerCase() === key
      ) {
        row.deletedAt = new Date(at.getTime());
        row.deletedBy = byAccountId;
        hidden += 1;
      }
    }
    return Promise.resolve(hidden);
  }

  unblockPubkeyByMessage(messageId: string): Promise<boolean> {
    for (const [pubkey, row] of this.#blockedPubkeys) {
      if (row.messageId === messageId) {
        this.#blockedPubkeys.delete(pubkey);
        return Promise.resolve(true);
      }
    }
    return Promise.resolve(false);
  }

  isPubkeyBlocked(pubkey: string): Promise<boolean> {
    return Promise.resolve(this.#blockedPubkeys.has(pubkey.toLowerCase()));
  }

  listBlockedPubkeys(): Promise<string[]> {
    return Promise.resolve([...this.#blockedPubkeys.keys()]);
  }

  listBlockedPubkeyRows(limit: number): Promise<NostrBlockedPubkeyRow[]> {
    return Promise.resolve(
      [...this.#blockedPubkeys.values()]
        .sort((a, b) => {
          const byTime = b.blockedAt.getTime() - a.blockedAt.getTime();
          if (byTime !== 0) {
            return byTime;
          }
          return b.pubkey.localeCompare(a.pubkey);
        })
        .slice(0, limit)
        .map((row) => ({ ...row, blockedAt: new Date(row.blockedAt.getTime()) })),
    );
  }

  updateZapReceiptGift(receiptEventId: string, patch: ZapReceiptGiftPatch): Promise<void> {
    const receipt = this.#receipts.get(receiptEventId);
    if (receipt === undefined) {
      return Promise.resolve();
    }
    if (patch.payerAccountId !== undefined) {
      receipt.payerAccountId = patch.payerAccountId;
    }
    if (patch.payerPubkey !== undefined) {
      receipt.payerPubkey = patch.payerPubkey;
    }
    if (patch.giftReplyId !== undefined) {
      receipt.giftReplyId = patch.giftReplyId;
    }
    if (patch.comment !== undefined) {
      receipt.comment = patch.comment;
    }
    return Promise.resolve();
  }

  getZapReceiptGift(receiptEventId: string): Promise<ZapReceiptGiftState | undefined> {
    const receipt = this.#receipts.get(receiptEventId);
    if (receipt === undefined) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      receiptEventId,
      messageId: receipt.messageId,
      sats: receipt.sats,
      payerAccountId: receipt.payerAccountId,
      payerPubkey: receipt.payerPubkey,
      zapRequestId: receipt.zapRequestId,
      giftReplyId: receipt.giftReplyId,
      comment: receipt.comment,
    });
  }

  listZapReceiptsAwaitingGiftReply(limit: number): Promise<ZapReceiptGiftRow[]> {
    const rows: ZapReceiptGiftRow[] = [];
    for (const [receiptEventId, receipt] of this.#receipts) {
      if (
        receipt.suppressGiftReply ||
        (receipt.payerAccountId === null && receipt.payerPubkey === null) ||
        receipt.giftReplyId !== null
      ) {
        continue;
      }
      rows.push({
        receiptEventId,
        messageId: receipt.messageId,
        sats: receipt.sats,
        payerAccountId: receipt.payerAccountId,
        payerPubkey: receipt.payerPubkey,
        zapRequestId: receipt.zapRequestId,
        receiptCreatedAt: (() => {
          const frame = this.#newestIndexedIngest(receiptEventId)?.receipt;
          const seconds = frame?.['created_at'];
          return typeof seconds === 'number' ? new Date(seconds * 1000) : null;
        })(),
        comment: receipt.comment,
      });
    }
    rows.sort((a, b) => a.receiptEventId.localeCompare(b.receiptEventId));
    return Promise.resolve(rows.slice(0, limit));
  }

  async deleteById(id: string): Promise<boolean> {
    const row = this.#rows.find((item) => item.id === id);
    if (
      row === undefined ||
      (row.goalRepayable === true && row.sats > 0) ||
      (row.shopNpub !== undefined && row.shopNpub !== null)
    ) {
      return false;
    }
    const childIds = this.#rows.filter((item) => item.parentId === id).map((item) => item.id);
    const ids = new Set([id, ...childIds]);
    const videos: { id: string; mime: ForumVideoContentType }[] = [];
    for (const item of this.#rows) {
      if (!ids.has(item.id)) {
        continue;
      }
      const mime = item.videoContentType;
      if (item.hasVideo === true && mime !== undefined && mime !== null) {
        videos.push({ id: item.id, mime });
      }
      const before = this.#knownStills(item.id);
      this.#photos.delete(item.id);
      this.#extraPhotos.delete(item.id);
      this.#notePhotoWrite(item.id, before);
    }
    this.#rows.splice(0, this.#rows.length, ...this.#rows.filter((item) => !ids.has(item.id)));
    const kept = this.#invoiceAttempts.filter((item) => !ids.has(item.messageId));
    this.#invoiceAttempts.length = 0;
    this.#invoiceAttempts.push(...kept);
    const keptEdits = this.#edits.filter((item) => !ids.has(item.messageId));
    this.#edits.length = 0;
    this.#edits.push(...keptEdits);
    for (const [receiptEventId, receipt] of this.#receipts) {
      if (ids.has(receipt.messageId)) {
        this.#receipts.delete(receiptEventId);
      }
    }
    for (const video of videos) {
      await removeForumVideo(video.id, video.mime);
    }
    return true;
  }

  markDeleted(id: string, at: Date, byAccountId: string, expectedSats?: number): Promise<boolean> {
    const target = this.#rows.find((item) => item.id === id);
    if (target === undefined) {
      return Promise.resolve(false);
    }
    if (expectedSats !== undefined && (target.deletedAt !== null || target.sats !== expectedSats)) {
      return Promise.resolve(false);
    }
    if (target.deletedAt === null) {
      target.deletedAt = new Date(at.getTime());
      target.deletedBy = byAccountId;
    }
    for (const child of this.#rows) {
      if (child.parentId !== id || child.deletedAt !== null) {
        continue;
      }
      child.deletedAt = new Date(at.getTime());
      child.deletedBy = byAccountId;
    }
    return Promise.resolve(true);
  }

  markUndeleted(id: string): Promise<boolean> {
    const target = this.#rows.find((item) => item.id === id);
    if (target === undefined) {
      return Promise.resolve(false);
    }
    if (target.deletedAt === null) {
      return Promise.resolve(true);
    }
    const stampAt = target.deletedAt.getTime();
    const stampBy = target.deletedBy;
    target.deletedAt = null;
    target.deletedBy = null;
    for (const child of this.#rows) {
      if (child.parentId !== id || child.deletedAt === null) {
        continue;
      }
      if (child.deletedAt.getTime() !== stampAt || child.deletedBy !== stampBy) {
        continue;
      }
      child.deletedAt = null;
      child.deletedBy = null;
    }
    return Promise.resolve(true);
  }

  setPlace(id: string, place: ForumPlace | null, edit?: MessageEditRow): Promise<boolean | string> {
    const row = this.#rows.find((item) => item.id === id);
    if (row === undefined || row.deletedAt !== null) {
      return Promise.resolve(false);
    }
    const next =
      place === null
        ? null
        : {
            lat: place.lat,
            lng: place.lng,
            label: place.label,
            address:
              place.address === undefined || place.address === null
                ? null
                : {
                    street: place.address.street,
                    houseNumber: place.address.houseNumber,
                    postalCode: place.address.postalCode,
                    city: place.address.city,
                    country: place.address.country,
                  },
          };
    const problem = shopPairProblem(row.text, next);
    if (problem !== null) {
      return Promise.resolve(problem);
    }
    const changed = !placesMatch(row.place ?? null, next);
    row.place = next;
    if (edit !== undefined && changed) {
      this.#edits.push(copyEdit(edit));
    }
    return Promise.resolve(true);
  }

  setShopAccount(
    id: string,
    account: { id: string; username: string; name: string } | null,
    edit?: MessageEditRow,
  ): Promise<boolean> {
    const row = this.#rows.find((item) => item.id === id);
    if (row === undefined || row.deletedAt !== null) {
      return Promise.resolve(false);
    }
    const next =
      account === null ? null : { id: account.id, username: account.username, name: account.name };
    const changed = !shopSnapshotsMatch(row.shopAccount, next);
    row.shopAccount = next;
    if (edit !== undefined && changed) {
      this.#edits.push(copyEdit(edit));
    }
    return Promise.resolve(true);
  }

  appendEdit(row: MessageEditRow): Promise<void> {
    this.#edits.push(copyEdit(row));
    return Promise.resolve();
  }

  listEdits(messageId: string): Promise<MessageEditRow[]> {
    const rows = this.#edits
      .filter((item) => item.messageId === messageId)
      .sort((a, b) => {
        const byTime = b.createdAt.getTime() - a.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return b.id.localeCompare(a.id);
      })
      .map((item) => copyEdit(item));
    return Promise.resolve(rows);
  }

  /**
   * Direct children of `parentId`, including hidden, Damus-only, and
   * gift-only rows. Oldest `createdAt` then `id` first. Missing parent → `[]`.
   *
   * @param parentId - Parent message id.
   * @returns Child row copies.
   */
  listDirectChildren(parentId: string): Promise<MessageRow[]> {
    const children = this.#rows
      .filter((row) => row.parentId === parentId)
      .sort((a, b) => {
        const byTime = a.createdAt.getTime() - b.createdAt.getTime();
        if (byTime !== 0) {
          return byTime;
        }
        return a.id.localeCompare(b.id);
      })
      .map((row) => copyRow(row));
    return Promise.resolve(children);
  }

  #claim(
    predicate: (row: MessageRow) => boolean,
    limit: number,
    nowMs: number,
    leaseMs: number,
  ): MessageRow[] {
    const claimed: MessageRow[] = [];
    for (const row of this.#rows) {
      if (claimed.length >= limit) {
        break;
      }
      if (!predicate(row)) {
        continue;
      }
      if (row.claimedUntil !== null && row.claimedUntil > nowMs) {
        continue;
      }
      row.claimedUntil = nowMs + leaseMs;
      claimed.push(copyRow(row));
    }
    return claimed;
  }
}

/** Row shape selected from `message` for list (no photo bytes). */
interface MessageSqlRow {
  id: string;
  account_id: string | null;
  name: string;
  text: string;
  created_at: Date | string;
  has_photo: boolean | number | string | null;
  photo_count?: number | string | null;
  video_content_type?: string | null;
  parent_id?: string | null;
  author_pubkey?: string | null;
  event_id?: string | null;
  nostr_publish_state?: string | null;
  sats?: string | number | null;
  fiat_usd?: string | number | null;
  fiat_chf?: string | number | null;
  fiat_eur?: string | number | null;
  fiat_php?: string | number | null;
  received_sats?: string | number | null;
  received_fiat_usd?: string | number | null;
  received_fiat_chf?: string | number | null;
  received_fiat_eur?: string | number | null;
  received_fiat_php?: string | number | null;
  goal_sats?: string | number | null;
  goal_repayable?: boolean | string | number | null;
  goal_term_days?: string | number | null;
  goal_funded_at?: Date | string | null;
  goal_closed_at?: Date | string | null;
  goal_debt_frozen?: boolean | null;
  goal_currency?: string | null;
  goal_amount?: string | number | null;
  goal_amount_text?: string | null;
  goal_fiat_usd?: string | number | null;
  goal_fiat_chf?: string | number | null;
  goal_fiat_eur?: string | number | null;
  goal_fiat_php?: string | number | null;
  place_lat?: string | number | null;
  place_lng?: string | number | null;
  place_label?: string | null;
  place_street?: string | null;
  place_house_number?: string | null;
  place_postal_code?: string | null;
  place_city?: string | null;
  place_country?: string | null;
  shop_account_id?: string | null;
  shop_username?: string | null;
  shop_name?: string | null;
  shop_nostr_pubkey?: string | null;
  mentions?: unknown;
  nostr_event?: Record<string, unknown> | string | null;
  claimed_until?: Date | string | null;
  nostr_first_attempt_at?: Date | string | null;
  nostr_publish_epoch?: string | null;
  nostr_attempts?: number | null;
  content_fp?: string | null;
  deleted_at?: Date | string | null;
  deleted_by?: string | null;
  reply_count?: string | number | null;
  photo_taken_at?: string | null;
  video_taken_at?: string | null;
  extra_photo_taken_ats?: unknown;
}

function optionalDate(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/** Row shape for `getPhoto`. */
interface MessagePhotoSqlRow {
  photo: Uint8Array | Buffer | number[] | null;
  photo_content_type: string | null;
  photo_taken_at?: string | null;
  video_taken_at?: string | null;
}

const FORUM_PHOTO_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);

function parseVideoContentType(value: string | null | undefined): ForumVideoContentType | null {
  if (value === 'video/mp4' || value === 'video/webm' || value === 'video/quicktime') {
    return value;
  }
  return null;
}

/** Map SQL address columns onto {@link ForumPlaceAddress}. All five or none. */
function placeAddressFromSql(
  street: string | null | undefined,
  houseNumber: string | null | undefined,
  postalCode: string | null | undefined,
  city: string | null | undefined,
  country: string | null | undefined,
): ForumPlaceAddress | null {
  if (
    street === null ||
    street === undefined ||
    houseNumber === null ||
    houseNumber === undefined ||
    postalCode === null ||
    postalCode === undefined ||
    city === null ||
    city === undefined ||
    country === null ||
    country === undefined
  ) {
    return null;
  }
  return { street, houseNumber, postalCode, city, country };
}

/** Map SQL place columns onto {@link ForumPlace}. A null pair (or one side) is no pin. */
function placeFromSql(
  lat: string | number | null | undefined,
  lng: string | number | null | undefined,
  label: string | null | undefined,
  street: string | null | undefined,
  houseNumber: string | null | undefined,
  postalCode: string | null | undefined,
  city: string | null | undefined,
  country: string | null | undefined,
): ForumPlace | null {
  if (lat === null || lat === undefined || lng === null || lng === undefined) {
    return null;
  }
  const latN = Number(lat);
  const lngN = Number(lng);
  if (!Number.isFinite(latN) || !Number.isFinite(lngN)) {
    return null;
  }
  return {
    lat: latN,
    lng: lngN,
    label: label === null || label === undefined || label === '' ? null : label,
    address: placeAddressFromSql(street, houseNumber, postalCode, city, country),
  };
}

/**
 * Text problem of a shop pair, or null when the pin is absent or incomplete.
 *
 * A null pin, or a pin {@link shopPlaceProblem} rejects, skips the text
 * check. A complete pin returns {@link shopTextProblem} of `text` against
 * that pin. Callers pass the new pin with the locked text, or the new text
 * with the locked pin.
 *
 * @param text - Note body checked against the pin.
 * @param place - Pin, or null when the note has none.
 * @returns The shop-place error string, or null when the pair is not rejected.
 */
function shopPairProblem(text: string, place: ForumPlace | null | undefined): string | null {
  /* v8 ignore next 3 -- copyRow and placeFromSql store null, never an omitted pin */
  if (place === undefined) {
    return null;
  }
  if (place === null || shopPlaceProblem(place) !== null) {
    return null;
  }
  return shopTextProblem(text, place);
}

/** Text and pin columns locked before a shop pin or text write. */
interface LockedShopPairRow {
  text: string;
  place_lat: string | number | null;
  place_lng: string | number | null;
  place_label: string | null;
  place_street: string | null;
  place_house_number: string | null;
  place_postal_code: string | null;
  place_city: string | null;
  place_country: string | null;
}

/** Living row lock for {@link PostgresMessageStore.setPlace} and `updateText`. */
const LOCK_SHOP_PAIR_SQL = `SELECT text, place_lat, place_lng, place_label,
            place_street, place_house_number, place_postal_code, place_city, place_country
     FROM message WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`;

/** Extra still capture times from `json_agg` (string or already-parsed). */
function parseExtraPhotoTakenAts(value: unknown): (string | null)[] {
  const raw = value ?? [];
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.map((item) => (typeof item === 'string' ? item : null));
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((item) => (typeof item === 'string' ? item : null));
}

/** Build `photoTakenAts` of length `photoCount` from SQL columns. */
function mapPhotoTakenAts(
  photoCount: number,
  photoTakenAt: string | null | undefined,
  extraRaw: unknown,
): (string | null)[] {
  if (photoCount === 0) {
    return [];
  }
  const extras = parseExtraPhotoTakenAts(extraRaw);
  const slot0 = typeof photoTakenAt === 'string' ? photoTakenAt : null;
  const times: (string | null)[] = [slot0];
  for (let i = 1; i < photoCount; i += 1) {
    const extra = extras[i - 1];
    times.push(typeof extra === 'string' ? extra : null);
  }
  return times;
}

/** Stored `@username` marks. Invalid JSON becomes an empty list. */
function parseStoredMentions(value: unknown): { accountId: string; username: string }[] {
  const raw = typeof value === 'string' ? safeJson(value) : value;
  if (!Array.isArray(raw)) {
    return [];
  }
  const marks: { accountId: string; username: string }[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const accountId = 'accountId' in item ? item.accountId : undefined;
    const username = 'username' in item ? item.username : undefined;
    if (typeof accountId === 'string' && typeof username === 'string') {
      marks.push({ accountId, username });
    }
  }
  return marks;
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return [];
  }
}

/**
 * Shop account columns. A set `shop_account_id` is the assigned till
 * account even when the joined username is null or blank (for example the
 * survivor of an account merge): `username` is then `null`, and only the
 * pay fields that need a username depend on it. `name` may be empty.
 */
function shopAccountFromSql(row: MessageSqlRow): MessageShopAccount | null {
  const id = row.shop_account_id;
  if (typeof id !== 'string' || id === '') {
    return null;
  }
  const username = row.shop_username;
  const name = row.shop_name;
  return {
    id,
    username: typeof username === 'string' && username.trim() !== '' ? username : null,
    name: typeof name === 'string' ? name : '',
  };
}

/** Map a SQL list row onto {@link MessageRow}. Unexported. */
function mapMessageRow(row: MessageSqlRow): MessageRow {
  const defaults = unsignedNostrDefaults();
  const state = row.nostr_publish_state;
  const photoCount = Number(row.photo_count ?? (row.has_photo ? 1 : 0));
  const mapped: MessageRow = {
    id: row.id,
    accountId: row.account_id,
    name: row.name,
    text: row.text,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    hasPhoto: Boolean(row.has_photo),
    photoCount,
    hasVideo:
      row.video_content_type !== null &&
      row.video_content_type !== undefined &&
      row.video_content_type !== '',
    videoContentType: parseVideoContentType(row.video_content_type),
    parentId: row.parent_id ?? null,
    authorPubkey: row.author_pubkey ?? null,
    eventId: row.event_id ?? defaults.eventId,
    nostrPublishState:
      state === 'pending' || state === 'published' || state === 'failed' || state === 'skipped'
        ? state
        : defaults.nostrPublishState,
    sats: Number(row.sats ?? defaults.sats),
    amountUsd: row.fiat_usd === null || row.fiat_usd === undefined ? null : String(row.fiat_usd),
    amountChf: row.fiat_chf === null || row.fiat_chf === undefined ? null : String(row.fiat_chf),
    amountEur: row.fiat_eur === null || row.fiat_eur === undefined ? null : String(row.fiat_eur),
    amountPhp: row.fiat_php === null || row.fiat_php === undefined ? null : String(row.fiat_php),
    receivedSats: Number(row.received_sats ?? 0),
    receivedAmountUsd:
      row.received_fiat_usd === null || row.received_fiat_usd === undefined
        ? null
        : String(row.received_fiat_usd),
    receivedAmountChf:
      row.received_fiat_chf === null || row.received_fiat_chf === undefined
        ? null
        : String(row.received_fiat_chf),
    receivedAmountEur:
      row.received_fiat_eur === null || row.received_fiat_eur === undefined
        ? null
        : String(row.received_fiat_eur),
    receivedAmountPhp:
      row.received_fiat_php === null || row.received_fiat_php === undefined
        ? null
        : String(row.received_fiat_php),
    goalSats: row.goal_sats === null || row.goal_sats === undefined ? null : Number(row.goal_sats),
    goalRepayable: row.goal_repayable === true ? true : null,
    goalTermDays:
      row.goal_term_days === null || row.goal_term_days === undefined
        ? null
        : Number(row.goal_term_days),
    goalFundedAt:
      row.goal_funded_at === null || row.goal_funded_at === undefined
        ? null
        : row.goal_funded_at instanceof Date
          ? row.goal_funded_at
          : new Date(row.goal_funded_at),
    goalClosedAt:
      row.goal_closed_at === null || row.goal_closed_at === undefined
        ? null
        : row.goal_closed_at instanceof Date
          ? row.goal_closed_at
          : new Date(row.goal_closed_at),
    goalDebtFrozen: row.goal_debt_frozen === true,
    goalCurrency: mapGoalCurrency(row.goal_currency),
    goalAmount:
      typeof row.goal_amount_text === 'string' && row.goal_amount_text !== ''
        ? row.goal_amount_text
        : mapGoalAmountText(row.goal_amount),
    goalAmountUsd: mapGoalFiatText(row.goal_fiat_usd),
    goalAmountChf: mapGoalFiatText(row.goal_fiat_chf),
    goalAmountEur: mapGoalFiatText(row.goal_fiat_eur),
    goalAmountPhp: mapGoalFiatText(row.goal_fiat_php),
    place: placeFromSql(
      row.place_lat,
      row.place_lng,
      row.place_label,
      row.place_street,
      row.place_house_number,
      row.place_postal_code,
      row.place_city,
      row.place_country,
    ),
    shopAccount: shopAccountFromSql(row),
    shopNpub:
      typeof row.shop_nostr_pubkey === 'string' ? nip19.npubEncode(row.shop_nostr_pubkey) : null,
    nostrEvent: normalizeSignedEvent(row.nostr_event) ?? null,
    claimedUntil: optionalDate(row.claimed_until),
    nostrFirstAttemptAt: optionalDate(row.nostr_first_attempt_at),
    nostrPublishEpoch: row.nostr_publish_epoch ?? defaults.nostrPublishEpoch,
    nostrAttempts: row.nostr_attempts ?? defaults.nostrAttempts,
    contentFp: row.content_fp ?? null,
    deletedAt:
      row.deleted_at === null || row.deleted_at === undefined
        ? null
        : row.deleted_at instanceof Date
          ? row.deleted_at
          : new Date(row.deleted_at),
    deletedBy: row.deleted_by ?? null,
    photoTakenAts: mapPhotoTakenAts(photoCount, row.photo_taken_at, row.extra_photo_taken_ats),
    ...(typeof row.video_taken_at === 'string' && row.video_taken_at !== ''
      ? { videoTakenAt: row.video_taken_at }
      : {}),
  };
  const marks = parseStoredMentions(row.mentions);
  if (marks.length > 0) {
    mapped.mentions = marks;
  }
  return mapped;
}

/** Coerce Postgres bytea drivers into a fresh {@link Uint8Array}. */
function toUint8Array(value: Uint8Array | Buffer | number[]): Uint8Array {
  if (value instanceof Uint8Array) {
    return value.slice();
  }
  return Uint8Array.from(value);
}

/** Shared SELECT list: Nostr columns plus has_photo, never photo bytea. */
const MESSAGE_SELECT_COLUMNS = `id, account_id, name, text, created_at,
              (photo IS NOT NULL) AS has_photo,
              ((photo IS NOT NULL)::int + COALESCE((SELECT COUNT(*)::int FROM message_extra_photo e WHERE e.message_id = message.id), 0)) AS photo_count,
              video_content_type,
              parent_id, author_pubkey,
              event_id, nostr_publish_state, sats, goal_sats, goal_repayable, goal_term_days,
              goal_funded_at, goal_closed_at, goal_debt_frozen,
              fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php,
              received_sats,
              received_fiat_usd::text AS received_fiat_usd,
              received_fiat_chf::text AS received_fiat_chf,
              received_fiat_eur::text AS received_fiat_eur,
              received_fiat_php::text AS received_fiat_php,
              place_lat, place_lng, place_label,
              place_street, place_house_number, place_postal_code, place_city, place_country,
              shop_account_id,
              (SELECT username FROM account WHERE account.id = message.shop_account_id) AS shop_username,
              (SELECT name FROM account WHERE account.id = message.shop_account_id) AS shop_name,
              (SELECT nostr_pubkey FROM shop_identity WHERE shop_identity.message_id = message.id) AS shop_nostr_pubkey,
              mentions,
              nostr_event, claimed_until, nostr_first_attempt_at, nostr_publish_epoch, nostr_attempts,
              content_fp, deleted_at, deleted_by,
              photo_taken_at, video_taken_at,
              goal_currency,
              goal_amount::text AS goal_amount,
              goal_amount_text,
              goal_fiat_usd::text AS goal_fiat_usd,
              goal_fiat_chf::text AS goal_fiat_chf,
              goal_fiat_eur::text AS goal_fiat_eur,
              goal_fiat_php::text AS goal_fiat_php,
              COALESCE(
                (
                  SELECT json_agg(e.photo_taken_at ORDER BY e.idx)
                  FROM message_extra_photo e
                  WHERE e.message_id = message.id
                ),
                '[]'::json
              ) AS extra_photo_taken_ats`;

/**
 * Durable {@link MessageStore} backed by Postgres.
 */
export class PostgresMessageStore implements MessageStore {
  readonly #sql: SqlClient;
  readonly #paymentFiat: Required<PaymentFiatStoreOptions>;
  readonly #transactionScoped: boolean;

  /**
   * @param sql - Parameter-bound SQL client (already migrated).
   * @param options - Optional fiat snapshot collaborators.
   * @param transactionScoped - Whether `sql` is an already-open transaction.
   */
  constructor(sql: SqlClient, options: PaymentFiatStoreOptions = {}, transactionScoped = false) {
    this.#sql = sql;
    this.#transactionScoped = transactionScoped;
    this.#paymentFiat = {
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      fiatRates: options.fiatRates ?? new InMemoryFiatStore(),
      now: options.now ?? Date.now,
    };
  }

  /**
   * Newest-first top-level notes from `message`, capped at `limit`, with
   * `replyCount` of live attributed children (`deleted_at IS NULL` and either
   * an account or a recorded zapper pubkey). Selects `(photo IS NOT NULL) AS has_photo`
   * and `video_content_type` (`hasVideo` / `videoContentType`) — never the
   * `photo` bytea column; video bytes live on disk under `MEDIA_DIR`, not as
   * bytea. Replies (`parent_id IS NOT NULL`) are excluded.
   *
   * @param limit - Maximum rows (`$1`).
   * @returns Mapped list rows.
   */
  async listLatest(limit: number): Promise<MessageListRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE parent_id IS NULL AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * One keyset page of live top-level notes from `message`, capped at
   * `query.limit`, with `replyCount` of live attributed children
   * (`deleted_at IS NULL` and either an account or a recorded zapper pubkey).
   * Same {@link MESSAGE_SELECT_COLUMNS} as {@link listLatest} — never the
   * `photo` bytea column. Name-copy profile notes without a photo, extra
   * stills, or video are omitted. A real About me stays.
   *
   * With a `country`, the country is read from each row's own coordinates
   * ({@link placeCountryCode}): pinned rows are read in keyset batches of
   * {@link COUNTRY_FEED_BATCH}, in feed order and with every other filter,
   * until the page is full or no row is left. No single query loads every pin,
   * a page that fills early stops reading, and a row is judged by the
   * coordinates read with it. A country with few matches walks the pinned rows
   * after the cursor, one batch per {@link COUNTRY_FEED_BATCH} rows.
   *
   * @param query - Mode, limit, exclusive keyset cursor, staff ids, and optional hashtag and country.
   * @returns Mapped list rows.
   */
  async listFeed(query: MessageFeedQuery): Promise<MessageListRow[]> {
    const { country, ...rest } = query;
    if (country === undefined || country === '') {
      return this.#listFeedPage(rest, false);
    }
    const matches: MessageListRow[] = [];
    let cursor = query.cursor;
    for (;;) {
      const batch = await this.#listFeedPage({ ...rest, limit: COUNTRY_FEED_BATCH, cursor }, true);
      for (const row of batch) {
        if (
          row.place !== undefined &&
          row.place !== null &&
          placeCountryCode(row.place) === country
        ) {
          matches.push(row);
          if (matches.length === query.limit) {
            return matches;
          }
        }
      }
      const last = batch[batch.length - 1];
      if (last === undefined || batch.length < COUNTRY_FEED_BATCH) {
        return matches;
      }
      cursor =
        query.mode === 'popular'
          ? { k: 's', s: last.sats, c: last.createdAt, i: last.id }
          : { k: 't', c: last.createdAt, i: last.id };
    }
  }

  /**
   * One keyset page for {@link listFeed}, without the country filter.
   *
   * @param query - The feed query without `country`.
   * @param pinnedOnly - Keep only rows with both place coordinates.
   * @returns Mapped list rows.
   */
  async #listFeedPage(
    query: Omit<MessageFeedQuery, 'country'>,
    pinnedOnly: boolean,
  ): Promise<MessageListRow[]> {
    const params: unknown[] = [query.limit];
    const filters: string[] = [
      'parent_id IS NULL',
      'deleted_at IS NULL',
      `NOT EXISTS (
         SELECT 1 FROM account
         WHERE account.profile_message_id = message.id
           AND message.photo IS NULL
           AND (message.video_content_type IS NULL OR trim(message.video_content_type) = '')
           AND NOT EXISTS (
             SELECT 1 FROM message_extra_photo extra
             WHERE extra.message_id = message.id
           )
           AND trim(message.text) <> ''
           AND (
             (trim(coalesce(account.name, '')) <> ''
               AND lower(trim(message.text)) = lower(trim(account.name)))
             OR (trim(coalesce(message.name, '')) <> ''
               AND lower(trim(message.text)) = lower(trim(message.name)))
           )
       )`,
    ];
    let orderBy = 'created_at DESC, id DESC';
    if (query.mode === 'unpaid') {
      filters.push('sats = 0');
    } else if (query.mode === 'active') {
      params.push(postgresTextArrayLiteral([...query.staffAccountIds]));
      filters.push(
        `(sats > 0 OR (account_id::text = ANY($${params.length}::text[]) AND goal_sats IS NULL AND goal_currency IS NULL))`,
      );
    } else if (query.mode === 'popular') {
      filters.push('sats > 0');
      orderBy = 'sats DESC, created_at DESC, id DESC';
    }
    const hashtag = query.hashtag;
    if (typeof hashtag === 'string' && hashtag !== '') {
      params.push(posixHashtagTokenPattern(hashtag));
      filters.push(`text ~* $${params.length}`);
    }
    if (pinnedOnly) {
      filters.push('place_lat IS NOT NULL AND place_lng IS NOT NULL');
    }
    if (query.cursor !== null) {
      if (query.mode === 'popular') {
        if (query.cursor.k === 's') {
          params.push(query.cursor.s, query.cursor.c, query.cursor.i);
          filters.push(
            `(sats, created_at, id) < ($${params.length - 2}, $${params.length - 1}, $${params.length})`,
          );
        }
      } else if (query.cursor.k === 't') {
        params.push(query.cursor.c, query.cursor.i);
        filters.push(`(created_at, id) < ($${params.length - 1}, $${params.length})`);
      }
    }
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE ${filters.join(' AND ')}
       ORDER BY ${orderBy}
       LIMIT $1`,
      params,
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * Oldest-first attributed replies for a parent note (account or zapper
   * pubkey). Live-only (`deleted_at IS NULL`) unless `includeHidden` is `true`.
   *
   * @param parentId - Parent message id (`$1`).
   * @param limit - Max rows (`$2`, default 200).
   * @param includeHidden - When `true`, omit the `deleted_at IS NULL` predicate.
   * @returns Mapped reply rows.
   */
  async listReplies(
    parentId: string,
    limit: number = 200,
    includeHidden?: boolean,
  ): Promise<MessageRow[]> {
    const hiddenFilter = includeHidden === true ? '' : ' AND deleted_at IS NULL';
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id = $1${hiddenFilter}
         AND (account_id IS NOT NULL
           OR (author_pubkey IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM nostr_zapper z
               WHERE z.pubkey = lower(message.author_pubkey))))
       ORDER BY created_at ASC, id ASC
       LIMIT $2`,
      [parentId, limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Newest-first live replies with a non-empty event id, capped at `limit`.
   * No zapper-attribution filter. Same {@link MESSAGE_SELECT_COLUMNS} as
   * {@link listReplies} — never the `photo` bytea column.
   *
   * @param limit - Maximum rows (`$1`).
   * @returns Mapped reply rows.
   */
  async listRecentReplies(limit: number): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id IS NOT NULL
         AND deleted_at IS NULL
         AND event_id IS NOT NULL
         AND event_id <> ''
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Direct-child ids of `parentId` (any `deleted_at`).
   *
   * @param parentId - Parent message id (`$1`).
   * @returns Child ids; empty when unknown or childless.
   */
  async listChildIds(parentId: string): Promise<string[]> {
    const rows = await this.#sql.query<{ id: string }>(
      `SELECT id FROM message WHERE parent_id = $1`,
      [parentId],
    );
    return rows.map((row) => row.id);
  }

  /**
   * Living notes and replies per UTC day. Soft-hidden rows are omitted.
   * Days with no rows are absent. Never selects photo or video bytes.
   *
   * @returns One entry per day that has a living row, oldest day first.
   */
  async postCountsByUtcDay(): Promise<PostDayCount[]> {
    const rows = await this.#sql.query<{ day: string; post_count: number | string }>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
              count(*)::int AS post_count
       FROM message
       WHERE deleted_at IS NULL
       GROUP BY 1
       ORDER BY 1`,
    );
    return rows.map((row) => ({ day: row.day, postCount: Number(row.post_count) }));
  }

  /**
   * Newest-first forum rows for operator debug (`created_at` desc, `id`
   * desc), including replies and soft-hidden notes. Never selects `photo`
   * bytea.
   *
   * @param limit - Maximum rows (`$1`).
   * @returns Mapped rows.
   */
  async listDebug(limit: number): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS} FROM message ORDER BY created_at DESC, id DESC LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Newest-hidden-first forum rows (`deleted_at` desc, `id` desc). Only
   * rows with `deleted_at IS NOT NULL`. Never selects `photo` bytea.
   *
   * @param limit - Maximum rows (`$1`).
   * @returns Mapped rows.
   */
  async listHidden(limit: number): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS} FROM message WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Up to two stored ids whose `lower(id::text)` starts with `$1`.
   * Includes soft-hidden rows. Never selects `photo` bytea.
   *
   * @param prefix - Hex prefix; lowercased, not trimmed (`$1`).
   * @returns At most two id strings.
   */
  async listIdsByPrefix(prefix: string): Promise<string[]> {
    const rows = await this.#sql.query<{ id: string }>(
      `SELECT id::text AS id FROM message
       WHERE lower(id::text) LIKE $1 || '%'
       LIMIT 2`,
      [prefix.toLowerCase()],
    );
    return rows.map((row) => row.id);
  }

  /**
   * Live top-level notes with both place coordinates, newest `created_at`
   * then `id` first. Never selects `photo` bytea.
   *
   * @param limit - Maximum rows (`$1`).
   * @returns Pin rows (`lat` / `lng` numeric; `label` null when unset).
   */
  async listPlaces(limit: number): Promise<
    Array<{
      id: string;
      name: string;
      createdAt: Date;
      lat: number;
      lng: number;
      label: string | null;
      address: ForumPlaceAddress | null;
      accountId: string | null;
      shop: boolean;
      shopNpub: string | null;
    }>
  > {
    const rows = await this.#sql.query<{
      id: string;
      name: string;
      created_at: Date | string;
      place_lat: string | number | null;
      place_lng: string | number | null;
      place_label: string | null;
      place_street: string | null;
      place_house_number: string | null;
      place_postal_code: string | null;
      place_city: string | null;
      place_country: string | null;
      account_id: string | null;
      shop_account_id: string | null;
      text: string;
      shop: boolean | null;
      shop_nostr_pubkey: string | null;
    }>(
      `SELECT id, name, created_at, place_lat, place_lng, place_label,
              place_street, place_house_number, place_postal_code, place_city, place_country,
              account_id, shop_account_id, text,
              (text ~* $2) AS shop,
              (SELECT nostr_pubkey FROM shop_identity s WHERE s.message_id = message.id) AS shop_nostr_pubkey
       FROM message
       WHERE parent_id IS NULL AND deleted_at IS NULL
         AND place_lat IS NOT NULL AND place_lng IS NOT NULL
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit, posixHashtagTokenPattern('21GiftsShop')],
    );
    return rows.map((row) => {
      const address = placeAddressFromSql(
        row.place_street,
        row.place_house_number,
        row.place_postal_code,
        row.place_city,
        row.place_country,
      );
      const place: ForumPlace = {
        lat: Number(row.place_lat),
        lng: Number(row.place_lng),
        label: row.place_label,
        address,
      };
      const listed = isListedShop({
        parentId: null,
        deletedAt: null,
        text: row.text,
        place,
        shopAccount: row.shop_account_id === null ? null : { id: row.shop_account_id },
      });
      return {
        id: row.id,
        name: row.name,
        createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
        lat: place.lat,
        lng: place.lng,
        label: row.place_label === null || row.place_label === undefined ? null : row.place_label,
        address,
        accountId: row.account_id,
        shop: row.shop === true,
        shopNpub:
          listed && row.shop_nostr_pubkey !== null ? nip19.npubEncode(row.shop_nostr_pubkey) : null,
      };
    });
  }

  /**
   * Live top-level shop pins with a till account and a shop identity,
   * newest `created_at` then `id` first. Never selects `photo` bytea; photo 0
   * contributes only its content type while it is set.
   *
   * @param limit - Maximum rows (`$1`).
   * @returns Shop pin rows (see {@link MessageStore.listShopPins}).
   */
  async listShopPins(limit: number): Promise<ShopPinRow[]> {
    const rows = await this.#sql.query<{
      id: string;
      text: string;
      place_lat: string | number;
      place_lng: string | number;
      place_label: string | null;
      place_street: string | null;
      place_house_number: string | null;
      place_postal_code: string | null;
      place_city: string | null;
      place_country: string | null;
      shop_account_id: string;
      photo_content_type: string | null;
      shop_nostr_pubkey: string;
    }>(
      `SELECT m.id, m.text, m.place_lat, m.place_lng, m.place_label,
              m.place_street, m.place_house_number, m.place_postal_code, m.place_city, m.place_country,
              m.shop_account_id,
              CASE WHEN m.photo IS NOT NULL THEN m.photo_content_type END AS photo_content_type,
              s.nostr_pubkey AS shop_nostr_pubkey
       FROM message m
       JOIN shop_identity s ON s.message_id = m.id
       WHERE m.parent_id IS NULL AND m.deleted_at IS NULL
         AND m.place_lat IS NOT NULL AND m.place_lng IS NOT NULL
         AND m.shop_account_id IS NOT NULL
         AND m.text ~* $2
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT $1`,
      [limit, posixHashtagTokenPattern('21GiftsShop')],
    );
    return rows.map((row) => {
      const place: ForumPlace = {
        lat: Number(row.place_lat),
        lng: Number(row.place_lng),
        label: row.place_label ?? null,
        address: placeAddressFromSql(
          row.place_street,
          row.place_house_number,
          row.place_postal_code,
          row.place_city,
          row.place_country,
        ),
      };
      const listed = isListedShop({
        parentId: null,
        deletedAt: null,
        text: row.text,
        place,
        shopAccount: { id: row.shop_account_id },
      });
      const type = row.photo_content_type;
      return {
        id: row.id,
        text: row.text,
        place,
        shopNpub: listed ? nip19.npubEncode(row.shop_nostr_pubkey) : null,
        photoContentType:
          type !== null && FORUM_PHOTO_TYPES.has(type) ? (type as ForumPhotoContentType) : null,
      };
    });
  }

  /**
   * Live top-level notes with a current `shop_account_id`. Does not filter
   * the shop hashtag in SQL.
   *
   * @returns Note id, assigned account id, and text.
   */
  async listLiveAssignedShops(): Promise<ShopNoteRef[]> {
    const rows = await this.#sql.query<{
      id: string;
      shop_account_id: string;
      text: string;
    }>(LIVE_ASSIGNED_SHOPS_SQL);
    return rows.map((row) => ({
      id: row.id,
      accountId: row.shop_account_id,
      text: row.text,
    }));
  }

  /**
   * Whether `accountId` has at least one live forum row that is not `excludeId`.
   *
   * @param accountId - Author account id (`$1`).
   * @param excludeId - Auto profile note id (`$2`), or `null` to exclude nothing extra.
   * @returns `true` when a matching live row exists.
   */
  async accountHasLivePost(accountId: string, excludeId: string | null): Promise<boolean> {
    const rows = await this.#sql.query<Record<string, unknown>>(
      `SELECT 1 FROM message
       WHERE account_id = $1
         AND deleted_at IS NULL
         AND ($2::uuid IS NULL OR id <> $2::uuid)
       LIMIT 1`,
      [accountId, excludeId],
    );
    return rows[0] !== undefined;
  }

  /**
   * Whether `accountId` has at least one live top-level forum row that is
   * not `excludeId`.
   *
   * @param accountId - Author account id (`$1`).
   * @param excludeId - Auto profile note id (`$2`), or `null` to exclude nothing extra.
   * @returns `true` when a matching live top-level row exists.
   */
  async accountHasLiveTopLevelPost(accountId: string, excludeId: string | null): Promise<boolean> {
    const rows = await this.#sql.query<Record<string, unknown>>(
      `SELECT 1 FROM message
       WHERE account_id = $1
         AND deleted_at IS NULL
         AND parent_id IS NULL
         AND ($2::uuid IS NULL OR id <> $2::uuid)
       LIMIT 1`,
      [accountId, excludeId],
    );
    return rows[0] !== undefined;
  }

  /**
   * Whether `accountId` has at least one top-level forum row that is not
   * `excludeId`, live or soft-hidden.
   *
   * @param accountId - Author account id (`$1`).
   * @param excludeId - Auto profile note id (`$2`), or `null` to exclude nothing extra.
   * @returns `true` when a matching top-level row exists.
   */
  async accountHasTopLevelPost(accountId: string, excludeId: string | null): Promise<boolean> {
    const rows = await this.#sql.query<Record<string, unknown>>(
      `SELECT 1 FROM message
       WHERE account_id = $1
         AND parent_id IS NULL
         AND ($2::uuid IS NULL OR id <> $2::uuid)
       LIMIT 1`,
      [accountId, excludeId],
    );
    return rows[0] !== undefined;
  }

  /**
   * Insert a text-only top-level note as the account's free first post in
   * one statement. `NOT EXISTS` skips an account that already has a
   * top-level note (live or hidden, other than `excludeId`). The row stores
   * `first_post_free = true`; the partial unique index
   * `message_first_post_free_uidx` makes a concurrent second first post wait
   * and then insert nothing (`ON CONFLICT DO NOTHING`).
   *
   * @param row - Fully formed top-level row (`parentId` null, `accountId` set).
   * @param excludeId - Auto profile note id, or `null` to exclude nothing extra.
   * @returns The stored row, or `undefined` when nothing was inserted.
   * @throws Error `first post must be a top-level note of an account` for a reply or a null account.
   */
  async createFirstPost(
    row: MessageRow,
    excludeId: string | null,
  ): Promise<MessageRow | undefined> {
    if (row.accountId === null || row.parentId !== null) {
      throw new Error('first post must be a top-level note of an account');
    }
    const stored = copyRow({
      ...unsignedNostrDefaults(),
      ...row,
      hasPhoto: false,
      hasVideo: false,
      videoContentType: null,
      contentFp: null,
      photoCount: 0,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      photoTakenAts: [],
    });
    applyStoredGoal(stored);
    const place = stored.place ?? null;
    const inserted = await this.#sql.query<{ id: string }>(
      `INSERT INTO message (
         id, account_id, name, text, created_at, nostr_publish_state, sats, author_pubkey,
         event_id, nostr_event, goal_sats, place_lat, place_lng, place_label,
         goal_currency, goal_amount, goal_fiat_usd, goal_fiat_chf, goal_fiat_eur, goal_fiat_php,
         goal_repayable, goal_term_days, shop_account_id, mentions, first_post_free,
         goal_amount_text
       )
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,
              $15,$16::numeric,$17::numeric,$18::numeric,$19::numeric,$20::numeric,
              $21,$22,$23,$24::jsonb,TRUE,$26
       WHERE NOT EXISTS (
         SELECT 1 FROM message
         WHERE account_id = $2
           AND parent_id IS NULL
           AND ($25::uuid IS NULL OR id <> $25::uuid)
       )
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        stored.id,
        stored.accountId,
        stored.name,
        stored.text,
        stored.createdAt,
        stored.nostrPublishState,
        stored.sats,
        stored.authorPubkey,
        stored.eventId,
        stored.nostrEvent,
        stored.goalSats ?? null,
        place === null ? null : place.lat,
        place === null ? null : place.lng,
        place === null ? null : place.label,
        stored.goalCurrency ?? null,
        stored.goalAmount ?? null,
        stored.goalAmountUsd ?? null,
        stored.goalAmountChf ?? null,
        stored.goalAmountEur ?? null,
        stored.goalAmountPhp ?? null,
        stored.goalRepayable === true ? true : null,
        stored.goalTermDays ?? null,
        stored.shopAccount?.id ?? null,
        JSON.stringify(stored.mentions ?? []),
        excludeId,
        stored.goalAmount ?? null,
      ],
    );
    return inserted.length === 0 ? undefined : stored;
  }

  /**
   * Whether `accountId` has at least one live top-level forum row that is
   * not `excludeId` and has media (photo 0, extra stills, or video).
   *
   * @param accountId - Author account id (`$1`).
   * @param excludeId - Auto profile note id (`$2`), or `null` to exclude nothing extra.
   * @returns `true` when a matching live top-level media row exists.
   */
  async accountHasLiveTopLevelMediaPost(
    accountId: string,
    excludeId: string | null,
  ): Promise<boolean> {
    const rows = await this.#sql.query<Record<string, unknown>>(
      `SELECT 1 FROM message
       WHERE account_id = $1
         AND deleted_at IS NULL
         AND parent_id IS NULL
         AND ($2::uuid IS NULL OR id <> $2::uuid)
         AND (
           photo IS NOT NULL
           OR (video_content_type IS NOT NULL AND video_content_type <> '')
           OR EXISTS (SELECT 1 FROM message_extra_photo e WHERE e.message_id = message.id)
         )
       LIMIT 1`,
      [accountId, excludeId],
    );
    return rows[0] !== undefined;
  }

  /**
   * Whether a `Welcome` reply authored by `platformAccountId` — the platform
   * or the Fond account — exists under one of the account's notes. Live and
   * soft-hidden rows both count.
   *
   * @param accountId - Member whose notes are checked (`$1`).
   * @param platformAccountId - Platform or Fond account id (`$2`).
   * @returns `true` when such a reply exists.
   */
  async accountHasWelcomeGift(accountId: string, platformAccountId: string): Promise<boolean> {
    const rows = await this.#sql.query<{ found?: number }>(
      `SELECT 1 AS found FROM message reply
       JOIN message parent ON parent.id = reply.parent_id
       WHERE reply.account_id = $2
         AND parent.account_id = $1
         AND trim(reply.text) = 'Welcome'
       LIMIT 1`,
      [accountId, platformAccountId],
    );
    return rows[0] !== undefined;
  }

  /**
   * Newest live top-level photo or video id for `accountId`, including About me.
   *
   * @param accountId - Author account id (`$1`).
   * @returns Message id, or `null` when none.
   */
  async latestLiveTopLevelMediaId(accountId: string): Promise<string | null> {
    const rows = await this.#sql.query<{ id?: string }>(
      `SELECT id FROM message
       WHERE account_id = $1
         AND deleted_at IS NULL
         AND parent_id IS NULL
         AND (
           photo IS NOT NULL
           OR (video_content_type IS NOT NULL AND video_content_type <> '')
           OR EXISTS (SELECT 1 FROM message_extra_photo e WHERE e.message_id = message.id)
         )
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [accountId],
    );
    const id = rows[0]?.id;
    return typeof id === 'string' && id !== '' ? id : null;
  }

  /**
   * Live post/reply totals for one 21.gifts author (`account_id = $1` and
   * `deleted_at IS NULL`). One `COUNT(*) FILTER` query; empty is zeros.
   *
   * @param accountId - Author account id (`$1`).
   * @returns `{ postCount, replyCount }` mapped via `Number`.
   */
  async countByAccount(accountId: string): Promise<AccountMessageCounts> {
    const rows = await this.#sql.query<{
      post_count: string | number | null;
      reply_count: string | number | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE parent_id IS NULL)::int AS post_count,
         COUNT(*) FILTER (WHERE parent_id IS NOT NULL)::int AS reply_count
       FROM message
       WHERE account_id = $1 AND deleted_at IS NULL`,
      [accountId],
    );
    const row = rows[0];
    return {
      postCount: Number(row?.post_count ?? 0),
      replyCount: Number(row?.reply_count ?? 0),
    };
  }

  /**
   * Live post/reply totals for one external Nostr author
   * (`account_id IS NULL`, `deleted_at IS NULL`, `author_pubkey` present,
   * `lower(author_pubkey) = $1`). `replyCount` is 0 unless `$1` is a
   * recorded zapper. One `COUNT(*) FILTER` query; empty is zeros.
   *
   * @param pubkey - External author pubkey (`$1`, already lowercased).
   * @returns `{ postCount, replyCount }` mapped via `Number`.
   */
  async countByPubkey(pubkey: string): Promise<AccountMessageCounts> {
    const key = pubkey.toLowerCase();
    const rows = await this.#sql.query<{
      post_count: string | number | null;
      reply_count: string | number | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE parent_id IS NULL)::int AS post_count,
         COUNT(*) FILTER (
           WHERE parent_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM nostr_zapper z WHERE z.pubkey = $1)
         )::int AS reply_count
       FROM message
       WHERE account_id IS NULL
         AND deleted_at IS NULL
         AND author_pubkey IS NOT NULL
         AND lower(author_pubkey) = $1`,
      [key],
    );
    const row = rows[0];
    return {
      postCount: Number(row?.post_count ?? 0),
      replyCount: Number(row?.reply_count ?? 0),
    };
  }

  /**
   * Uncapped count of live attributed direct children of `parentId`
   * (`parent_id = $1` and `deleted_at IS NULL`, account or recorded zapper
   * pubkey). Unknown id is 0.
   *
   * @param parentId - Parent message id (`$1`).
   * @returns Count of matching children, mapped via `Number` (0 when none).
   */
  async countAttributedReplies(parentId: string): Promise<number> {
    const rows = await this.#sql.query<{
      reply_count: string | number | null;
    }>(
      `SELECT COUNT(*)::int AS reply_count
       FROM message child
       WHERE child.parent_id = $1
         AND child.deleted_at IS NULL
         AND (child.account_id IS NOT NULL
           OR (child.author_pubkey IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM nostr_zapper z
               WHERE z.pubkey = lower(child.author_pubkey))))`,
      [parentId],
    );
    const row = rows[0];
    const count = row === undefined ? undefined : row.reply_count;
    return Number(count === null || count === undefined ? 0 : count);
  }

  /**
   * Newest-first live top-level notes for one account, capped at `limit`,
   * with `replyCount` of live attributed children — a 21.gifts author or an
   * external zapper row with `author_pubkey` (same subquery as
   * {@link listLatest}).
   *
   * @param accountId - Author account id (`$1`).
   * @param limit - Maximum rows (`$2`).
   * @returns Mapped list rows.
   */
  async listPostsByAccount(accountId: string, limit: number): Promise<MessageListRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE parent_id IS NULL AND deleted_at IS NULL AND account_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [accountId, limit],
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * Newest-first live top-level notes for one external pubkey, capped at
   * `limit`, with `replyCount` of live attributed children — a 21.gifts
   * author or an external zapper row with `author_pubkey` (same subquery as
   * {@link listPostsByAccount}).
   *
   * @param pubkey - External author pubkey (`$1`, already lowercased).
   * @param limit - Maximum rows (`$2`).
   * @returns Mapped list rows.
   */
  async listPostsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]> {
    const key = pubkey.toLowerCase();
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND account_id IS NULL
         AND author_pubkey IS NOT NULL
         AND lower(author_pubkey) = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [key, limit],
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * Uncapped live top-level `#21GiftsShop` notes for one 21.gifts account
   * (`parent_id IS NULL`, `deleted_at IS NULL`, `text ~* $2`, assigned
   * `shop_account_id = $1` or else unassigned `account_id = $1`). Empty
   * is 0.
   *
   * @param accountId - Shop account id (`$1`).
   * @returns Count of matching shops, mapped via `Number`.
   */
  async countShopsByAccount(accountId: string): Promise<number> {
    const rows = await this.#sql.query<{ shop_count: string | number | null }>(
      `SELECT COUNT(*)::int AS shop_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND text ~* $2
         AND (shop_account_id = $1 OR (shop_account_id IS NULL AND account_id = $1))`,
      [accountId, posixHashtagTokenPattern(SHOP_HASHTAG)],
    );
    const row = rows[0];
    return Number(row?.shop_count ?? 0);
  }

  /**
   * Newest-first live top-level `#21GiftsShop` notes for one account,
   * capped at `limit`, with `replyCount` of live attributed children —
   * a 21.gifts author or an external zapper row with `author_pubkey`
   * (same subquery as {@link listPostsByAccount}).
   *
   * @param accountId - Shop account id (`$1`).
   * @param limit - Maximum rows (`$3`).
   * @returns Mapped list rows.
   */
  async listShopsByAccount(accountId: string, limit: number): Promise<MessageListRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND text ~* $2
         AND (shop_account_id = $1 OR (shop_account_id IS NULL AND account_id = $1))
       ORDER BY created_at DESC, id DESC
       LIMIT $3`,
      [accountId, posixHashtagTokenPattern(SHOP_HASHTAG), limit],
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * Uncapped live top-level `#21GiftsShop` notes for one external pubkey
   * (`account_id IS NULL`, `shop_account_id IS NULL`, `deleted_at IS NULL`,
   * `author_pubkey` present, `lower(author_pubkey) = $1`, `text ~* $2`).
   * Empty is 0.
   *
   * @param pubkey - External author pubkey (`$1`, already lowercased).
   * @returns Count of matching shops, mapped via `Number`.
   */
  async countShopsByPubkey(pubkey: string): Promise<number> {
    const key = pubkey.toLowerCase();
    const rows = await this.#sql.query<{ shop_count: string | number | null }>(
      `SELECT COUNT(*)::int AS shop_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND account_id IS NULL
         AND shop_account_id IS NULL
         AND author_pubkey IS NOT NULL
         AND lower(author_pubkey) = $1
         AND text ~* $2`,
      [key, posixHashtagTokenPattern(SHOP_HASHTAG)],
    );
    const row = rows[0];
    return Number(row?.shop_count ?? 0);
  }

  /**
   * Newest-first live top-level `#21GiftsShop` notes for one external
   * pubkey, capped at `limit`, with `replyCount` of live attributed
   * children (same subquery as {@link listPostsByAccount}).
   *
   * @param pubkey - External author pubkey (`$1`, already lowercased).
   * @param limit - Maximum rows (`$3`).
   * @returns Mapped list rows.
   */
  async listShopsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]> {
    const key = pubkey.toLowerCase();
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND account_id IS NULL
         AND shop_account_id IS NULL
         AND author_pubkey IS NOT NULL
         AND lower(author_pubkey) = $1
         AND text ~* $2
       ORDER BY created_at DESC, id DESC
       LIMIT $3`,
      [key, posixHashtagTokenPattern(SHOP_HASHTAG), limit],
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * Uncapped live top-level credit notes for one 21.gifts account
   * (`parent_id IS NULL`, `deleted_at IS NULL`, `goal_repayable IS TRUE`,
   * `account_id = $1`). Empty is 0.
   *
   * @param accountId - Author account id (`$1`).
   * @returns Count of matching credits, mapped via `Number`.
   */
  async countCreditsByAccount(accountId: string): Promise<number> {
    const rows = await this.#sql.query<{ credit_count: string | number | null }>(
      `SELECT COUNT(*)::int AS credit_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND goal_repayable IS TRUE
         AND account_id = $1`,
      [accountId],
    );
    const row = rows[0];
    return Number(row?.credit_count ?? 0);
  }

  /**
   * Newest-first live top-level credit notes for one account,
   * capped at `limit`, with `replyCount` of live attributed children —
   * a 21.gifts author or an external zapper row with `author_pubkey`
   * (same subquery as {@link listPostsByAccount}).
   *
   * @param accountId - Author account id (`$1`).
   * @param limit - Maximum rows (`$2`).
   * @returns Mapped list rows.
   */
  async listCreditsByAccount(accountId: string, limit: number): Promise<MessageListRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND goal_repayable IS TRUE
         AND account_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [accountId, limit],
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * Uncapped live top-level credit notes for one external pubkey
   * (`account_id IS NULL`, `deleted_at IS NULL`, `author_pubkey` present,
   * `lower(author_pubkey) = $1`, `goal_repayable IS TRUE`). Empty is 0.
   *
   * @param pubkey - External author pubkey (`$1`, already lowercased).
   * @returns Count of matching credits, mapped via `Number`.
   */
  async countCreditsByPubkey(pubkey: string): Promise<number> {
    const key = pubkey.toLowerCase();
    const rows = await this.#sql.query<{ credit_count: string | number | null }>(
      `SELECT COUNT(*)::int AS credit_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND goal_repayable IS TRUE
         AND account_id IS NULL
         AND author_pubkey IS NOT NULL
         AND lower(author_pubkey) = $1`,
      [key],
    );
    const row = rows[0];
    return Number(row?.credit_count ?? 0);
  }

  /**
   * Newest-first live top-level credit notes for one external
   * pubkey, capped at `limit`, with `replyCount` of live attributed
   * children (same subquery as {@link listPostsByAccount}).
   *
   * @param pubkey - External author pubkey (`$1`, already lowercased).
   * @param limit - Maximum rows (`$2`).
   * @returns Mapped list rows.
   */
  async listCreditsByPubkey(pubkey: string, limit: number): Promise<MessageListRow[]> {
    const key = pubkey.toLowerCase();
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS},
              (SELECT COUNT(*)::int FROM message child
               WHERE child.parent_id = message.id AND child.deleted_at IS NULL
                 AND (child.account_id IS NOT NULL
                   OR (child.author_pubkey IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM nostr_zapper z
                       WHERE z.pubkey = lower(child.author_pubkey))))) AS reply_count
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND goal_repayable IS TRUE
         AND account_id IS NULL
         AND author_pubkey IS NOT NULL
         AND lower(author_pubkey) = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [key, limit],
    );
    return rows.map((row) => ({
      ...mapMessageRow(row),
      replyCount: Number(row.reply_count ?? 0),
    }));
  }

  /**
   * Newest-first live replies for one account (`parent_id IS NOT NULL`,
   * `deleted_at IS NULL`, `account_id = $1`). No `replyCount`.
   *
   * @param accountId - Author account id (`$1`).
   * @param limit - Maximum rows (`$2`).
   * @returns Mapped reply rows.
   */
  async listRepliesByAccount(accountId: string, limit: number): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id IS NOT NULL AND deleted_at IS NULL AND account_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [accountId, limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Newest-first live replies for one external pubkey.
   * `parent_id IS NOT NULL`, `deleted_at IS NULL`, `account_id IS NULL`,
   * and `lower(author_pubkey) = $1`. Empty when `$1` is not a recorded zapper.
   * No `replyCount`.
   *
   * @param pubkey - External author pubkey (`$1`, already lowercased).
   * @param limit - Maximum rows (`$2`).
   * @returns Mapped reply rows.
   */
  async listRepliesByPubkey(pubkey: string, limit: number): Promise<MessageRow[]> {
    const key = pubkey.toLowerCase();
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id IS NOT NULL
         AND deleted_at IS NULL
         AND account_id IS NULL
         AND author_pubkey IS NOT NULL
         AND lower(author_pubkey) = $1
         AND EXISTS (SELECT 1 FROM nostr_zapper z WHERE z.pubkey = $1)
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [key, limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Non-null top-level event ids for inbound reply REQ.
   *
   * @param limit - Max ids (`$1`).
   * @returns Event id strings, newest first.
   */
  async listPublishedEventIds(limit: number): Promise<string[]> {
    const rows = await this.#sql.query<{ event_id: string }>(
      `SELECT event_id FROM message
       WHERE event_id IS NOT NULL AND parent_id IS NULL AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => row.event_id);
  }

  /**
   * Insert `row`, mentions, and optional stills in one data-modifying CTE and return it.
   *
   * Writes `content_fp` when media is present, `accountId` is not null, and
   * `eventId` is null. A non-null `parentId` requires a live parent
   * (`deletedAt` null): INSERT SELECT WHERE EXISTS. Replies bind `goal_sats`
   * SQL null even when the row carried a positive `goalSats`, bind
   * `goal_repayable` SQL null even when the row carried `true`, bind
   * `goal_term_days` SQL null even when the row carried a term, and bind place
   * columns and `shop_account_id` SQL null even when the row carried a pin or
   * a shop account. A top-level note stores `row.shopAccount`'s id on the same
   * insert. A 0-row insert calls
   * `getById(stored.id)` and returns that row when present (gift-reply retry
   * after the parent was later deleted); otherwise throws, no insert. On unique
   * violation (`23505`), if `getById(stored.id)` matches that id, return that
   * row (no unlink — gift-reply retry). Otherwise unlink any video written for
   * the new id and return the existing live row from
   * {@link findLiveByAccountContent} when its place matches. A different place
   * throws `place conflicts with live media`.
   *
   * @param row - Fully formed message.
   * @param photo - Optional decoded photo.
   * @param video - Optional forum video (MIME on the row; bytes via `writeForumVideo` / disk).
   * @param extraPhotos - Optional extra stills (indices 1..n, max 9). Ignored when `video` is set.
   * @returns The stored row after a successful insert (a copy) with `hasPhoto`
   *   from `photo`, `photoCount` from photo 0 plus extras, and `hasVideo` /
   *   `videoContentType` from `video`. INSERT
   *   failure leaves no message or extra-photo row and unlinks the video
   *   (`removeForumVideo`), except unique violation
   *   when `getById(stored.id)` matches that id (gift-reply retry, no unlink).
   */
  async create(
    row: MessageRow,
    photo?: ForumPhoto,
    video?: ForumVideo,
    extraPhotos?: readonly ForumPhoto[],
    fiat?: FiatAmounts | null,
  ): Promise<MessageRow> {
    const extras = video !== undefined ? [] : [...(extraPhotos ?? [])];
    if (extras.length > 0 && photo === undefined) {
      throw new Error('extra photos require photo 0');
    }
    const hasPhoto = photo !== undefined;
    const hasVideo = video !== undefined;
    const snapshot = await resolvePaymentFiat(row.sats, row.createdAt, fiat, this.#paymentFiat);
    const contentFp =
      (photo !== undefined || video !== undefined) && row.accountId !== null && row.eventId === null
        ? video !== undefined
          ? forumContentFingerprint(row.text, video.bytes)
          : extras.length > 0
            ? forumContentFingerprint(
                row.text,
                photo!.bytes,
                extras.map((item) => item.bytes),
              )
            : forumContentFingerprint(row.text, photo!.bytes)
        : null;
    const stored = copyRow({
      ...unsignedNostrDefaults(),
      ...row,
      hasPhoto,
      hasVideo,
      videoContentType: video === undefined ? null : video.contentType,
      contentFp,
      photoCount: (hasPhoto ? 1 : 0) + extras.length,
      amountUsd: snapshot?.usd ?? null,
      amountChf: snapshot?.chf ?? null,
      amountEur: snapshot?.eur ?? null,
      amountPhp: snapshot?.php ?? null,
      photoTakenAts: photoTakenAtsForCreate(photo, extras),
      ...(typeof video?.takenAt === 'string' ? { videoTakenAt: video.takenAt } : {}),
    });
    applyStoredGoal(stored);
    stored.place = stored.parentId !== null ? null : (stored.place ?? null);
    // A reply never stores a shop account. A top-level note keeps the one on the row.
    if (stored.parentId !== null) {
      stored.shopAccount = null;
    }
    if (video !== undefined) {
      await writeForumVideo(stored.id, video);
    }
    const marks = stored.mentions ?? [];
    const params: unknown[] = [
      stored.id,
      stored.accountId,
      stored.name,
      stored.text,
      photo === undefined ? null : photo.bytes,
      photo === undefined ? null : photo.contentType,
      stored.videoContentType,
      stored.createdAt,
      stored.nostrPublishState,
      stored.sats,
      stored.parentId,
      stored.authorPubkey,
      stored.eventId,
      stored.nostrEvent,
      contentFp,
      stored.goalSats ?? null,
      stored.amountUsd ?? null,
      stored.amountChf ?? null,
      stored.amountEur ?? null,
      stored.amountPhp ?? null,
      photo === undefined ? null : (photo.takenAt ?? null),
      typeof video?.takenAt === 'string' ? video.takenAt : null,
      stored.place === null ? null : stored.place.lat,
      stored.place === null ? null : stored.place.lng,
      stored.place === null ? null : stored.place.label,
      stored.place?.address?.street ?? null,
      stored.place?.address?.houseNumber ?? null,
      stored.place?.address?.postalCode ?? null,
      stored.place?.address?.city ?? null,
      stored.place?.address?.country ?? null,
      stored.goalCurrency ?? null,
      stored.goalAmount ?? null,
      stored.goalAmountUsd ?? null,
      stored.goalAmountChf ?? null,
      stored.goalAmountEur ?? null,
      stored.goalAmountPhp ?? null,
      stored.goalRepayable === true ? true : null,
      stored.goalTermDays ?? null,
      stored.shopAccount?.id ?? null,
      stored.receivedSats,
      stored.receivedAmountUsd ?? null,
      stored.receivedAmountChf ?? null,
      stored.receivedAmountEur ?? null,
      stored.receivedAmountPhp ?? null,
    ];
    const extraSlots: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const extra = extras[index];
      const base = 45 + index * 3;
      extraSlots.push(`(${index + 1}, $${base}::bytea, $${base + 1}::text, $${base + 2}::text)`);
      params.push(
        extra === undefined ? null : extra.bytes,
        extra === undefined ? null : extra.contentType,
        extra === undefined ? null : (extra.takenAt ?? null),
      );
    }
    params.push(JSON.stringify(marks));
    params.push(stored.goalAmount ?? null);
    try {
      const createSql = `WITH inserted AS (
           INSERT INTO message (
           id, account_id, name, text, photo, photo_content_type, video_content_type, created_at,
           nostr_publish_state, sats, parent_id, author_pubkey, event_id, nostr_event, content_fp, goal_sats,
           fiat_usd, fiat_chf, fiat_eur, fiat_php, photo_taken_at, video_taken_at,
           place_lat, place_lng, place_label, place_street, place_house_number, place_postal_code, place_city, place_country,
           goal_currency, goal_amount, goal_fiat_usd, goal_fiat_chf, goal_fiat_eur, goal_fiat_php, goal_repayable, goal_term_days,
           shop_account_id, received_sats, received_fiat_usd, received_fiat_chf, received_fiat_eur, received_fiat_php,
           mentions, goal_amount_text
         )
         SELECT
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,
           $17::numeric,$18::numeric,$19::numeric,$20::numeric,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,
           $31,$32::numeric,$33::numeric,$34::numeric,$35::numeric,$36::numeric,$37,$38,$39,
           $40,$41::numeric,$42::numeric,$43::numeric,$44::numeric,$72::jsonb,$73
         WHERE $11::uuid IS NULL OR EXISTS (
           SELECT 1 FROM message p WHERE p.id = $11 AND p.deleted_at IS NULL
         )
         RETURNING id
       ), extra_rows AS (
         INSERT INTO message_extra_photo (
           message_id, idx, photo, photo_content_type, photo_taken_at
         )
         SELECT inserted.id, extra.idx, extra.photo,
           extra.content_type, extra.taken_at
         FROM inserted
         JOIN (VALUES ${extraSlots.join(', ')})
           AS extra(idx, photo, content_type, taken_at) ON extra.photo IS NOT NULL
         RETURNING message_id
       )
       SELECT id FROM inserted`;
      const inserted =
        stored.parentId === null
          ? (await this.#sql.execute(createSql, params), [{ id: stored.id }])
          : await this.#sql.query<{ id: string }>(createSql, params);
      if (inserted.length === 0) {
        const byId = await this.getById(stored.id);
        if (byId !== undefined && byId.id === stored.id) {
          return byId;
        }
        throw new Error('parent missing or deleted');
      }
    } catch (err) {
      if (isUniqueViolation(err)) {
        const byId = await this.getById(stored.id);
        if (byId !== undefined && byId.id === stored.id) {
          return byId;
        }
      }
      if (video !== undefined) {
        await removeForumVideo(stored.id, video.contentType);
      }
      if (isUniqueViolation(err) && contentFp !== null && stored.accountId !== null) {
        const existing = await this.findLiveByAccountContent(
          stored.accountId,
          stored.parentId ?? null,
          contentFp,
        );
        if (existing !== undefined) {
          if (!placesMatch(existing.place ?? null, stored.place ?? null)) {
            throw new Error('place conflicts with live media');
          }
          return existing;
        }
      }
      throw err;
    }
    return stored;
  }

  /**
   * Oldest live row for the same account, parent, and content fingerprint.
   *
   * @param accountId - Author account id (`$1`).
   * @param parentId - Parent note id, or `null` for top-level (`$2`).
   * @param contentFp - Content fingerprint hex (`$3`).
   * @returns The oldest matching live row, or `undefined`.
   */
  async findLiveByAccountContent(
    accountId: string,
    parentId: string | null,
    contentFp: string,
  ): Promise<MessageRow | undefined> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE account_id = $1
         AND content_fp = $3
         AND deleted_at IS NULL
         AND (
           ($2::uuid IS NULL AND parent_id IS NULL)
           OR parent_id IS NOT DISTINCT FROM $2
         )
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      [accountId, parentId, contentFp],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async deleteById(id: string): Promise<boolean> {
    const deleteLocked = (
      sql: SqlClient,
    ): Promise<Array<{ id: string; video_content_type: string | null }>> =>
      sql.query<{ id: string; video_content_type: string | null }>(
        `WITH targets AS (
           SELECT id, video_content_type FROM message WHERE id = $1 OR parent_id = $1
         ), del_receipts AS (
           DELETE FROM nostr_zap_receipt WHERE message_id IN (SELECT id FROM targets)
         ), del_invoices AS (
           DELETE FROM message_invoice WHERE message_id IN (SELECT id FROM targets)
         ), del_rows AS (
           DELETE FROM message WHERE id IN (SELECT id FROM targets) RETURNING id
         )
         SELECT id, video_content_type FROM targets`,
        [id],
      );
    const targets =
      this.#sql.transaction === undefined
        ? await this.#sql.query<{ id: string; video_content_type: string | null }>(
            `WITH
         root AS (
           SELECT id
           FROM message
           WHERE id = $1 AND NOT (goal_repayable IS TRUE AND sats > 0)
             AND NOT EXISTS (SELECT 1 FROM shop_identity WHERE message_id = message.id)
           FOR UPDATE
         ),
         targets AS (
           SELECT id, video_content_type
           FROM message
           WHERE id IN (SELECT id FROM root) OR parent_id IN (SELECT id FROM root)
         ),
         del_receipts AS (
           DELETE FROM nostr_zap_receipt
           WHERE message_id IN (SELECT id FROM targets)
         ),
         del_invoices AS (
           DELETE FROM message_invoice
           WHERE message_id IN (SELECT id FROM targets)
         ),
         del_rows AS (
           DELETE FROM message
           WHERE id IN (SELECT id FROM targets)
           RETURNING id
         )
       SELECT t.id, t.video_content_type FROM targets t`,
            [id],
          )
        : await this.#sql.transaction(async (tx) => {
            const roots = await tx.query<{
              goal_repayable: boolean | null;
              sats: number | string;
            }>(`SELECT goal_repayable, sats FROM message WHERE id = $1 FOR UPDATE`, [id]);
            const root = roots[0];
            if (root === undefined || (root.goal_repayable === true && Number(root.sats) > 0)) {
              return [];
            }
            const identities = await tx.query<Record<string, unknown>>(
              `SELECT 1 FROM shop_identity WHERE message_id = $1`,
              [id],
            );
            return identities[0] === undefined ? deleteLocked(tx) : [];
          });
    if (targets.length === 0) {
      return false;
    }
    for (const target of targets) {
      const mime = parseVideoContentType(target.video_content_type);
      if (mime !== null) {
        await removeForumVideo(target.id, mime);
      }
    }
    return true;
  }

  async markDeleted(
    id: string,
    at: Date,
    byAccountId: string,
    expectedSats?: number,
  ): Promise<boolean> {
    if (expectedSats !== undefined) {
      const held = await this.#sql.query<{ id: string }>(
        `WITH held AS (
           UPDATE message SET deleted_at = $2, deleted_by = $3
           WHERE id = $1 AND deleted_at IS NULL AND sats = $4
           RETURNING id
         ), replies AS (
           UPDATE message SET deleted_at = $2, deleted_by = $3
           WHERE parent_id = $1 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM held)
           RETURNING id
         )
         SELECT id FROM held`,
        [id, at, byAccountId, expectedSats],
      );
      return held[0] !== undefined;
    }
    const rows = await this.#sql.query<{ id: string }>(
      `WITH target AS (
         SELECT id FROM message WHERE id = $1
       ), tagged AS (
         UPDATE message SET deleted_at = $2, deleted_by = $3
         WHERE deleted_at IS NULL AND (id = $1 OR parent_id = $1)
           AND EXISTS (SELECT 1 FROM target)
         RETURNING id
       )
       SELECT id FROM target`,
      [id, at, byAccountId],
    );
    return rows[0] !== undefined;
  }

  async markUndeleted(id: string): Promise<boolean> {
    const rows = await this.#sql.query<{ id: string }>(
      `WITH target AS (
         SELECT id, deleted_at, deleted_by FROM message WHERE id = $1
       ), cleared AS (
         UPDATE message m
         SET deleted_at = NULL, deleted_by = NULL
         FROM target t
         WHERE t.deleted_at IS NOT NULL
           AND (
             m.id = t.id
             OR (
               m.parent_id = t.id
               AND m.deleted_at IS NOT DISTINCT FROM t.deleted_at
               AND m.deleted_by IS NOT DISTINCT FROM t.deleted_by
             )
           )
         RETURNING m.id
       )
       SELECT id FROM target`,
      [id],
    );
    return rows[0] !== undefined;
  }

  async setPlace(
    id: string,
    place: ForumPlace | null,
    edit?: MessageEditRow,
  ): Promise<boolean | string> {
    const lat = place === null ? null : place.lat;
    const lng = place === null ? null : place.lng;
    const label = place === null ? null : place.label;
    const street = place === null || place.address === null ? null : place.address.street;
    const houseNumber = place === null || place.address === null ? null : place.address.houseNumber;
    const postalCode = place === null || place.address === null ? null : place.address.postalCode;
    const city = place === null || place.address === null ? null : place.address.city;
    const country = place === null || place.address === null ? null : place.address.country;
    const placeParams = [id, lat, lng, label, street, houseNumber, postalCode, city, country];
    const writePlace = `UPDATE message SET place_lat = $2, place_lng = $3, place_label = $4,
            place_street = $5, place_house_number = $6, place_postal_code = $7,
            place_city = $8, place_country = $9
         WHERE id = $1 AND deleted_at IS NULL RETURNING id`;
    const writePlaceHistory = `WITH locked AS (
         SELECT id, place_lat, place_lng, place_label, place_street, place_house_number,
                place_postal_code, place_city, place_country
         FROM message WHERE id = $1 AND deleted_at IS NULL FOR UPDATE
       ), updated AS (
         UPDATE message SET place_lat = $2, place_lng = $3, place_label = $4,
            place_street = $5, place_house_number = $6, place_postal_code = $7,
            place_city = $8, place_country = $9
         FROM locked
         WHERE message.id = locked.id
           AND message.deleted_at IS NULL
           AND (
             locked.place_lat IS DISTINCT FROM $2
             OR locked.place_lng IS DISTINCT FROM $3
             OR locked.place_label IS DISTINCT FROM $4
             OR locked.place_street IS DISTINCT FROM $5
             OR locked.place_house_number IS DISTINCT FROM $6
             OR locked.place_postal_code IS DISTINCT FROM $7
             OR locked.place_city IS DISTINCT FROM $8
             OR locked.place_country IS DISTINCT FROM $9
           )
         RETURNING message.id
       ), inserted AS (
         INSERT INTO message_edit (id, message_id, actor_id, created_at, field, before, after)
         SELECT $10, locked.id, $11, $12, $13, $14::jsonb, $15::jsonb
         FROM locked
         WHERE EXISTS (SELECT 1 FROM updated)
         RETURNING id
       )
       SELECT id FROM message WHERE id = (SELECT id FROM locked)`;
    const writeOn = async (
      db: SqlClient,
      current: MessageEditRow | undefined,
    ): Promise<boolean> => {
      if (current === undefined) {
        const rows = await db.query<{ id: string }>(writePlace, placeParams);
        return rows[0] !== undefined;
      }
      const rows = await db.query<{ id: string }>(writePlaceHistory, [
        ...placeParams,
        current.id,
        current.actorId,
        current.createdAt,
        current.field,
        JSON.stringify(current.before),
        JSON.stringify(current.after),
      ]);
      return rows[0] !== undefined;
    };
    const sql = this.#sql;
    if (sql.transaction !== undefined) {
      return sql.transaction(async (tx) => {
        const locked = await tx.query<LockedShopPairRow>(LOCK_SHOP_PAIR_SQL, [id]);
        const lockedRow = locked[0];
        if (lockedRow === undefined) {
          return false;
        }
        const problem = shopPairProblem(lockedRow.text, place);
        if (problem !== null) {
          return problem;
        }
        return writeOn(tx, edit);
      });
    }
    return writeOn(sql, edit);
  }

  async setShopAccount(
    id: string,
    account: { id: string; username: string; name: string } | null,
    edit?: MessageEditRow,
  ): Promise<boolean> {
    const accountId = account === null ? null : account.id;
    if (edit === undefined) {
      const rows = await this.#sql.query<{ id: string }>(
        `UPDATE message SET shop_account_id = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
        [id, accountId],
      );
      return rows[0] !== undefined;
    }
    const rows = await this.#sql.query<{ id: string }>(
      `WITH locked AS (
         SELECT id, shop_account_id FROM message WHERE id = $1 AND deleted_at IS NULL FOR UPDATE
       ), updated AS (
         UPDATE message SET shop_account_id = $2
         FROM locked
         WHERE message.id = locked.id
           AND message.deleted_at IS NULL
           AND locked.shop_account_id IS DISTINCT FROM $2
         RETURNING message.id
       ), inserted AS (
         INSERT INTO message_edit (id, message_id, actor_id, created_at, field, before, after)
         SELECT $3, locked.id, $4, $5, $6, $7::jsonb, $8::jsonb
         FROM locked
         WHERE EXISTS (SELECT 1 FROM updated)
         RETURNING id
       )
       SELECT id FROM message WHERE id = (SELECT id FROM locked)`,
      [
        id,
        accountId,
        edit.id,
        edit.actorId,
        edit.createdAt,
        edit.field,
        JSON.stringify(edit.before),
        JSON.stringify(edit.after),
      ],
    );
    return rows[0] !== undefined;
  }

  async appendEdit(row: MessageEditRow): Promise<void> {
    await this.#sql.execute(
      `INSERT INTO message_edit (id, message_id, actor_id, created_at, field, before, after)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
      [
        row.id,
        row.messageId,
        row.actorId,
        row.createdAt,
        row.field,
        JSON.stringify(row.before),
        JSON.stringify(row.after),
      ],
    );
  }

  async listEdits(messageId: string): Promise<MessageEditRow[]> {
    const rows = await this.#sql.query<{
      id: string;
      message_id: string;
      actor_id: string;
      created_at: Date | string;
      field: string;
      before: unknown;
      after: unknown;
    }>(
      `SELECT id, message_id, actor_id, created_at, field, before, after
       FROM message_edit
       WHERE message_id = $1
       ORDER BY created_at DESC, id DESC`,
      [messageId],
    );
    return rows.map((row) => ({
      id: row.id,
      messageId: row.message_id,
      actorId: row.actor_id,
      createdAt: new Date(row.created_at),
      field: mapEditField(row.field),
      before: readStoredEditJson(row.before, mapEditField(row.field)),
      after: readStoredEditJson(row.after, mapEditField(row.field)),
    }));
  }

  /**
   * Direct children of `parentId` (`parent_id = $1`), including hidden,
   * Damus-only, and gift-only rows. Oldest `created_at` then `id` first.
   * Missing parent → `[]`.
   *
   * @param parentId - Parent message id (`$1`).
   * @returns Mapped child rows.
   */
  async listDirectChildren(parentId: string): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS} FROM message WHERE parent_id = $1 ORDER BY created_at ASC, id ASC`,
      [parentId],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async getById(id: string): Promise<MessageRow | undefined> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async getByIds(ids: readonly string[]): Promise<MessageRow[]> {
    if (ids.length === 0) return [];
    // One array-literal string: Bun SQL cannot bind a JavaScript array.
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message WHERE id = ANY($1::uuid[])`,
      [postgresTextArrayLiteral(ids)],
    );
    return rows.map(mapMessageRow);
  }

  async getByEventId(eventId: string): Promise<MessageRow | undefined> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message WHERE event_id = $1`,
      [eventId],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async claimUnsigned(limit: number, nowMs: number, leaseMs: number): Promise<MessageRow[]> {
    const until = new Date(nowMs + leaseMs);
    const rows = await this.#sql.query<MessageSqlRow>(
      `UPDATE message SET claimed_until = $1
       WHERE id IN (
         SELECT m.id FROM message m
         WHERE m.event_id IS NULL AND m.nostr_publish_state = 'pending'
           AND m.account_id IS NOT NULL
           AND m.deleted_at IS NULL
           AND (m.claimed_until IS NULL OR m.claimed_until <= $2)
           AND (
             m.parent_id IS NULL
             OR EXISTS (
               SELECT 1 FROM message p
               WHERE p.id = m.parent_id AND p.event_id IS NOT NULL
             )
           )
         ORDER BY m.created_at ASC, m.id ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING ${MESSAGE_SELECT_COLUMNS}`,
      [until, new Date(nowMs), limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async claimUnpublished(limit: number, nowMs: number, leaseMs: number): Promise<MessageRow[]> {
    const until = new Date(nowMs + leaseMs);
    const rows = await this.#sql.query<MessageSqlRow>(
      `UPDATE message SET claimed_until = $1
       WHERE id IN (
         SELECT id FROM message
         WHERE event_id IS NOT NULL AND nostr_publish_state = 'pending'
           AND deleted_at IS NULL
           AND (claimed_until IS NULL OR claimed_until <= $2)
         ORDER BY created_at ASC, id ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING ${MESSAGE_SELECT_COLUMNS}`,
      [until, new Date(nowMs), limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async listPendingSigned(limit: number): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id IS NULL
         AND deleted_at IS NULL
         AND event_id IS NOT NULL AND nostr_publish_state = 'pending'
         AND (
           nostr_event IS NULL
           OR NOT EXISTS (
             SELECT 1
             FROM jsonb_array_elements(
               CASE
                 WHEN jsonb_typeof(COALESCE(nostr_event->'tags', 'null'::jsonb)) = 'array'
                 THEN nostr_event->'tags'
                 ELSE '[]'::jsonb
               END
             ) AS tag
             WHERE tag->>0 = 't' AND tag->>1 = 'bitcoin'
           )
         )
       ORDER BY created_at ASC, id ASC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async clearSignedEvent(id: string, expectedEventId: string | null): Promise<void> {
    await this.#sql.execute(
      `UPDATE message SET event_id = NULL, nostr_event = NULL, claimed_until = NULL
       WHERE id = $1 AND nostr_publish_state = 'pending' AND event_id IS NOT DISTINCT FROM $2
         AND NOT EXISTS (SELECT 1 FROM message child WHERE child.parent_id = message.id)`,
      [id, expectedEventId],
    );
  }

  async listSignedMissingPhoto(limit: number): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id IS NULL AND deleted_at IS NULL
         AND event_id IS NOT NULL AND photo IS NOT NULL AND sats = 0
         AND nostr_publish_state = 'published'
         AND nostr_attempts < ${MAX_PUBLISH_ATTEMPTS}
         AND NOT EXISTS (SELECT 1 FROM message child WHERE child.parent_id = message.id)
         AND (video_content_type IS NULL OR video_content_type = '')
         AND (
           nostr_event IS NULL
           OR COALESCE(nostr_event->>'content', '') NOT LIKE '%/messages/' || id::text || '/photo.%'
         )
       ORDER BY created_at ASC, id ASC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async listSignedMissingVideo(limit: number): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id IS NULL AND deleted_at IS NULL AND event_id IS NOT NULL
         AND video_content_type IN ('video/mp4', 'video/webm', 'video/quicktime')
         AND sats = 0
         AND nostr_publish_state = 'published'
         AND nostr_attempts < ${MAX_PUBLISH_ATTEMPTS}
         AND NOT EXISTS (SELECT 1 FROM message child WHERE child.parent_id = message.id)
         AND (
           nostr_event IS NULL
           OR COALESCE(nostr_event->>'content', '') NOT LIKE '%/messages/' || id::text || '/video.%'
         )
       ORDER BY created_at ASC, id ASC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async listSignedMissingHashtags(
    limit: number,
    extraHashtagsByAccountId?: ReadonlyMap<string, readonly string[]>,
    excludeIds?: ReadonlySet<string>,
  ): Promise<MessageRow[]> {
    const extras = extraHashtagBindings(extraHashtagsByAccountId);
    const extraClause =
      extras === null
        ? ''
        : `
           OR EXISTS (
             SELECT 1
             FROM unnest($2::text[], $3::text[]) AS extra(account_id, pattern)
             WHERE message.account_id::text = extra.account_id
               AND NOT (LOWER(COALESCE(nostr_event->>'content', '')) ~ extra.pattern)
           )`;
    const excludeList = excludeIds === undefined || excludeIds.size === 0 ? null : [...excludeIds];
    const excludeParamIndex = extras === null ? 2 : 4;
    const excludeClause =
      excludeList === null
        ? ''
        : `\n         AND NOT (id::text = ANY($${excludeParamIndex}::text[]))`;
    const params: unknown[] =
      extras === null
        ? [limit]
        : [
            limit,
            postgresTextArrayLiteral(extras.accountIds),
            postgresTextArrayLiteral(extras.patterns),
          ];
    if (excludeList !== null) {
      params.push(postgresTextArrayLiteral(excludeList));
    }
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS}
       FROM message
       WHERE parent_id IS NULL AND deleted_at IS NULL AND event_id IS NOT NULL AND sats = 0
         AND nostr_publish_state = 'published'
         AND nostr_attempts < ${MAX_PUBLISH_ATTEMPTS}
         AND NOT EXISTS (SELECT 1 FROM message child WHERE child.parent_id = message.id)
         AND (
           nostr_event IS NULL
           OR jsonb_typeof(nostr_event->'content') IS DISTINCT FROM 'string'
           OR NOT (LOWER(COALESCE(nostr_event->>'content', '')) ~ '#21gifts([^a-z0-9_]|$)')
           OR NOT (LOWER(COALESCE(nostr_event->>'content', '')) ~ '#bitcoin([^a-z0-9_]|$)')${extraClause}
         )${excludeClause}
       ORDER BY created_at ASC, id ASC
       LIMIT $1`,
      params,
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async resetSignedEvent(id: string, expectedEventId: string | null): Promise<void> {
    await this.#sql.execute(
      `UPDATE message SET event_id = NULL, nostr_event = NULL, claimed_until = NULL,
         nostr_publish_state = 'pending', nostr_publish_epoch = NULL,
         nostr_attempts = message.nostr_attempts + 1,
         nostr_first_attempt_at = COALESCE(message.nostr_first_attempt_at, now())
       WHERE id = $1 AND event_id IS NOT DISTINCT FROM $2 AND sats = 0
         AND NOT EXISTS (SELECT 1 FROM message child WHERE child.parent_id = message.id)`,
      [id, expectedEventId],
    );
  }

  async updateText(
    id: string,
    text: string,
    edit?: MessageEditRow,
  ): Promise<MessageRow | undefined | string> {
    const writeText = `UPDATE message SET text = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING ${MESSAGE_SELECT_COLUMNS}`;
    const writeTextHistory = `WITH locked AS (
         SELECT id, text FROM message WHERE id = $1 AND deleted_at IS NULL FOR UPDATE
       ), updated AS (
         UPDATE message SET text = $2
         FROM locked
         WHERE message.id = locked.id
           AND message.deleted_at IS NULL
           AND locked.text IS DISTINCT FROM $2
         RETURNING message.id
       ), inserted AS (
         INSERT INTO message_edit (id, message_id, actor_id, created_at, field, before, after)
         SELECT $3, locked.id, $4, $5, $6, $7::jsonb, $8::jsonb
         FROM locked
         WHERE EXISTS (SELECT 1 FROM updated)
         RETURNING id
       )
       SELECT id FROM locked`;
    const writeOn = async (
      db: SqlClient,
      current: MessageEditRow | undefined,
      readBack: () => Promise<MessageRow | undefined>,
    ): Promise<MessageRow | undefined> => {
      if (current === undefined) {
        const rows = await db.query<MessageSqlRow>(writeText, [id, text]);
        const written = rows[0];
        return written === undefined ? undefined : mapMessageRow(written);
      }
      const ids = await db.query<{ id: string }>(writeTextHistory, [
        id,
        text,
        current.id,
        current.actorId,
        current.createdAt,
        current.field,
        JSON.stringify(current.before),
        JSON.stringify(current.after),
      ]);
      if (ids[0] === undefined) {
        return undefined;
      }
      return readBack();
    };
    const sql = this.#sql;
    if (sql.transaction !== undefined) {
      return sql.transaction(async (tx) => {
        const locked = await tx.query<LockedShopPairRow>(LOCK_SHOP_PAIR_SQL, [id]);
        const lockedRow = locked[0];
        if (lockedRow === undefined) {
          return undefined;
        }
        const problem = shopPairProblem(
          text,
          placeFromSql(
            lockedRow.place_lat,
            lockedRow.place_lng,
            lockedRow.place_label,
            lockedRow.place_street,
            lockedRow.place_house_number,
            lockedRow.place_postal_code,
            lockedRow.place_city,
            lockedRow.place_country,
          ),
        );
        if (problem !== null) {
          return problem;
        }
        return writeOn(tx, edit, async () => {
          // Same transaction: another connection cannot see this UPDATE yet.
          const rows = await tx.query<MessageSqlRow>(
            `SELECT ${MESSAGE_SELECT_COLUMNS} FROM message WHERE id = $1`,
            [id],
          );
          const written = rows[0];
          return written === undefined ? undefined : mapMessageRow(written);
        });
      });
    }
    return writeOn(sql, edit, () => {
      // The write and this read are separate statements. One statement cannot
      // see its own UPDATE, so the returned text would still be the old body.
      return this.getById(id);
    });
  }

  async updatePhoto(id: string, photo: ForumPhoto | null): Promise<MessageRow | undefined> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `UPDATE message SET photo = $2, photo_content_type = $3, photo_taken_at = $4 WHERE id = $1 RETURNING ${MESSAGE_SELECT_COLUMNS}`,
      [
        id,
        photo === null ? null : photo.bytes,
        photo === null ? null : photo.contentType,
        photo === null || typeof photo.takenAt !== 'string' ? null : photo.takenAt,
      ],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async replacePhotos(id: string, photos: readonly ForumPhoto[]): Promise<MessageRow | undefined> {
    const kept = photos.slice(0, 10);
    const first = kept[0];
    const extras = kept.slice(1);
    const params: unknown[] = [
      id,
      first === undefined ? null : first.bytes,
      first === undefined ? null : first.contentType,
      first === undefined || typeof first.takenAt !== 'string' ? null : first.takenAt,
    ];
    const slots: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const extra = extras[index];
      const base = 5 + index * 3;
      slots.push(`(${index + 1}, $${base}::bytea, $${base + 1}::text, $${base + 2})`);
      params.push(
        extra === undefined ? null : extra.bytes,
        extra === undefined ? null : extra.contentType,
        extra === undefined || typeof extra.takenAt !== 'string' ? null : extra.takenAt,
      );
    }
    params.push(kept.length - 1);
    const rows = await this.#sql.query<{ id: string }>(
      `WITH updated AS (
         UPDATE message
         SET photo = $2, photo_content_type = $3, photo_taken_at = $4
         WHERE id = $1
         RETURNING id
       ), upserted AS (
         INSERT INTO message_extra_photo (message_id, idx, photo, photo_content_type, photo_taken_at)
         SELECT updated.id, v.idx, v.photo, v.content_type, v.taken_at
         FROM updated
         JOIN (VALUES ${slots.join(', ')}) AS v(idx, photo, content_type, taken_at)
           ON v.photo IS NOT NULL
         ON CONFLICT (message_id, idx) DO UPDATE
         SET photo = EXCLUDED.photo,
             photo_content_type = EXCLUDED.photo_content_type,
             photo_taken_at = EXCLUDED.photo_taken_at
         RETURNING message_id
       ), removed AS (
         DELETE FROM message_extra_photo AS extra
         USING updated
         WHERE extra.message_id = updated.id AND extra.idx > $32
         RETURNING extra.message_id
       )
       SELECT id FROM updated`,
      params,
    );
    // Same statement cannot see the new stills. Read them afterwards.
    if (rows[0] === undefined) {
      return undefined;
    }
    return this.getById(id);
  }

  async updateSignedEvent(
    id: string,
    eventId: string,
    nostrEvent: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const rows = await this.#sql.query<{ id: string }>(
        `UPDATE message SET event_id = $2, nostr_event = $3::jsonb WHERE id = $1 RETURNING id`,
        [id, eventId, nostrEvent],
      );
      return rows[0] !== undefined;
      /* v8 ignore next 3 -- unique_violation on event_id */
    } catch {
      return false;
    }
  }

  async updatePublishState(
    id: string,
    state: NostrPublishState,
    epoch: string | null,
  ): Promise<void> {
    await this.#sql.execute(
      `UPDATE message SET nostr_publish_state = $2, nostr_publish_epoch = $3 WHERE id = $1`,
      [id, state, epoch],
    );
  }

  async addSats(id: string, extraSats: number, delta: FiatAmounts | null): Promise<void> {
    await this.#sql.execute(
      `UPDATE message
       SET sats = sats + $2,
           fiat_usd = CASE
             WHEN $2::bigint = 0 THEN fiat_usd
             WHEN $3::numeric IS NULL THEN fiat_usd
             WHEN fiat_usd IS NULL THEN $3::numeric
             ELSE fiat_usd + $3::numeric
           END,
           fiat_chf = CASE
             WHEN $2::bigint = 0 THEN fiat_chf
             WHEN $4::numeric IS NULL THEN fiat_chf
             WHEN fiat_chf IS NULL THEN $4::numeric
             ELSE fiat_chf + $4::numeric
           END,
           fiat_eur = CASE
             WHEN $2::bigint = 0 THEN fiat_eur
             WHEN $5::numeric IS NULL THEN fiat_eur
             WHEN fiat_eur IS NULL THEN $5::numeric
             ELSE fiat_eur + $5::numeric
           END,
           fiat_php = CASE
             WHEN $2::bigint = 0 THEN fiat_php
             WHEN $6::numeric IS NULL THEN fiat_php
             WHEN fiat_php IS NULL THEN $6::numeric
             ELSE fiat_php + $6::numeric
           END,
           goal_funded_at = CASE
             WHEN goal_repayable IS TRUE
              AND goal_funded_at IS NULL
              AND ${goalReachedSql('message', {
                sats: '$2::bigint',
                usd: '$3::numeric',
                chf: '$4::numeric',
                eur: '$5::numeric',
                php: '$6::numeric',
              })}
             THEN now()
             ELSE goal_funded_at
           END
       WHERE id = $1`,
      [
        id,
        extraSats,
        delta?.usd ?? null,
        delta?.chf ?? null,
        delta?.eur ?? null,
        delta?.php ?? null,
      ],
    );
  }

  async addReceivedSats(id: string, extraSats: number, delta: FiatAmounts | null): Promise<void> {
    await this.#sql.execute(
      `UPDATE message
       SET received_sats = received_sats + $2,
           received_fiat_usd = CASE
             WHEN $2::bigint = 0 THEN received_fiat_usd
             WHEN $3::numeric IS NULL THEN received_fiat_usd
             WHEN received_fiat_usd IS NULL THEN $3::numeric
             ELSE received_fiat_usd + $3::numeric
           END,
           received_fiat_chf = CASE
             WHEN $2::bigint = 0 THEN received_fiat_chf
             WHEN $4::numeric IS NULL THEN received_fiat_chf
             WHEN received_fiat_chf IS NULL THEN $4::numeric
             ELSE received_fiat_chf + $4::numeric
           END,
           received_fiat_eur = CASE
             WHEN $2::bigint = 0 THEN received_fiat_eur
             WHEN $5::numeric IS NULL THEN received_fiat_eur
             WHEN received_fiat_eur IS NULL THEN $5::numeric
             ELSE received_fiat_eur + $5::numeric
           END,
           received_fiat_php = CASE
             WHEN $2::bigint = 0 THEN received_fiat_php
             WHEN $6::numeric IS NULL THEN received_fiat_php
             WHEN received_fiat_php IS NULL THEN $6::numeric
             ELSE received_fiat_php + $6::numeric
           END
       WHERE id = $1`,
      [
        id,
        extraSats,
        delta?.usd ?? null,
        delta?.chf ?? null,
        delta?.eur ?? null,
        delta?.php ?? null,
      ],
    );
  }

  /**
   * Sum of zap sats per 21.gifts payer of one note.
   *
   * Each receipt adds the fiat of its oldest indexed ingest line on the same
   * note, the amount fixed when it was paid (`created_at` ascending, then
   * `id` ascending, `outcome = 'indexed'`, same `message_id`). A later ingest
   * does not replace it. A missing line or a null column stays null.
   *
   * @param messageId - Forum note.
   * @returns Positive contributions. External payers without an account are omitted.
   */
  async listCreditPayers(messageId: string): Promise<
    {
      accountId: string;
      sats: number;
      usd: string | null;
      chf: string | null;
      eur: string | null;
      php: string | null;
    }[]
  > {
    const rows = await this.#creditPayerRows(messageId, undefined);
    return rows.map((row) => {
      const debtFrozen = row.debt_frozen === true || row.debt_frozen === 't';
      const snapshotCurrency = row.snapshot_currency ?? (debtFrozen ? row.goal_currency : null);
      const frozen =
        row.snapshot_units === null || row.snapshot_units === undefined
          ? debtFrozen
            ? '0.00'
            : null
          : storedAmountFromCents(BigInt(row.snapshot_units));
      return {
        accountId: row.account_id as string,
        sats: Number(row.sats),
        usd: snapshotCurrency === 'USD' ? frozen : row.usd,
        chf: snapshotCurrency === 'CHF' ? frozen : row.chf,
        eur: snapshotCurrency === 'EUR' ? frozen : row.eur,
        php: snapshotCurrency === 'PHP' ? frozen : row.php,
      };
    });
  }

  #creditPayerRows(
    messageId: string,
    through: Date | 'closed' | null | undefined,
    includeUnassigned = false,
  ): Promise<CreditPayerQueryRow[]> {
    const useFundedBoundary = through === undefined;
    const useClosedBoundary = through === 'closed';
    const throughTimestamp = through instanceof Date ? through : null;
    return this.#sql.query<CreditPayerQueryRow>(
      `WITH payers AS (
       SELECT r.payer_account_id AS account_id,
              SUM(r.sats)::bigint AS sats,
              SUM(i.fiat_usd)::text AS usd,
              SUM(i.fiat_chf)::text AS chf,
              SUM(i.fiat_eur)::text AS eur,
              SUM(i.fiat_php)::text AS php,
              m.goal_debt_frozen AS debt_frozen,
              m.goal_currency
       FROM nostr_zap_receipt r
       LEFT JOIN LATERAL (
         SELECT fiat_usd, fiat_chf, fiat_eur, fiat_php
         FROM nostr_zap_ingest
         WHERE receipt_id = r.event_id
           AND outcome = 'indexed'
           AND message_id = r.message_id
         ORDER BY created_at ASC, id ASC
         LIMIT 1
       ) i ON true
       JOIN message m ON m.id = r.message_id
       WHERE r.message_id = $1::uuid
         AND ($5::boolean OR r.payer_account_id IS NOT NULL)
         AND (
           (
             $2::boolean
             AND (
               m.goal_funded_at IS NULL
               OR r.recorded_at IS NULL
               OR r.recorded_at <= m.goal_funded_at
             )
           )
           OR (
             NOT $2::boolean
             AND (
               (
      $3::boolean
                 AND (
                   r.recorded_at IS NULL
                   OR r.recorded_at <= m.goal_closed_at
                 )
               )
               OR (
      NOT $3::boolean
                 AND (
                   $4::timestamptz IS NULL
                   OR r.recorded_at IS NULL
                   OR r.recorded_at <= $4::timestamptz
                 )
               )
             )
           )
         )
       GROUP BY r.payer_account_id, m.goal_debt_frozen, m.goal_currency
       )
       SELECT p.*, s.currency AS snapshot_currency, s.units AS snapshot_units
       FROM payers p
       LEFT JOIN message_credit_payer_snapshot s
        ON s.message_id = $1::uuid AND s.account_id = p.account_id
       ORDER BY p.account_id`,
      [messageId, useFundedBoundary, useClosedBoundary, throughTimestamp, includeUnassigned],
    );
  }

  async previewCreditPayerSnapshot(
    messageId: string,
    currency: 'USD' | 'CHF' | 'EUR' | 'PHP',
    through?: Date | 'closed',
    includeUnassigned = false,
  ): Promise<CreditPayerSnapshotPreview[]> {
    const rows = await this.#creditPayerRows(messageId, through ?? null, includeUnassigned);
    return rows.map((row) => {
      const amount =
        currency === 'USD'
          ? row.usd
          : currency === 'CHF'
            ? row.chf
            : currency === 'EUR'
              ? row.eur
              : row.php;
      return {
        accountId: row.account_id ?? '',
        sats: Number(row.sats),
        units: amount === null ? 0n : (fiatAmountToCents(amount) ?? 0n),
      };
    });
  }

  async sumUnassignedCreditSats(
    messageId: string,
    includeAfterFunding = false,
    through?: 'closed',
  ): Promise<number> {
    const useClosedBoundary = through === 'closed';
    const rows = await this.#sql.query<{ sats: string | number | null }>(
      `SELECT COALESCE(SUM(r.sats), 0)::bigint AS sats
       FROM nostr_zap_receipt r
       JOIN message m ON m.id = r.message_id
       WHERE r.message_id = $1::uuid AND r.payer_account_id IS NULL
         AND (
           $2::boolean
           OR m.goal_funded_at IS NULL
           OR r.recorded_at IS NULL
           OR r.recorded_at <= m.goal_funded_at
         )
         AND (
           (
             $3::boolean
             AND (
               r.recorded_at IS NULL
               OR r.recorded_at <= m.goal_closed_at
             )
           )
           OR NOT $3::boolean
         )`,
      [messageId, includeAfterFunding, useClosedBoundary],
    );
    return Number(rows[0]?.sats ?? 0);
  }

  async listRepayments(
    messageId: string,
  ): Promise<{ dayIndex: number; recipientAccountId: string; dueSats: number; paidAt: Date }[]> {
    const rows = await this.#sql.query<{
      day_index: number;
      recipient_account_id: string;
      due_sats: string | number;
      paid_at: Date | string;
    }>(
      `SELECT day_index, recipient_account_id, due_sats, paid_at
       FROM message_repayment
       WHERE message_id = $1`,
      [messageId],
    );
    return rows.map((row) => ({
      dayIndex: Number(row.day_index),
      recipientAccountId: row.recipient_account_id,
      dueSats: Number(row.due_sats),
      paidAt: row.paid_at instanceof Date ? row.paid_at : new Date(row.paid_at),
    }));
  }

  async listLoanLedger(accountId: string): Promise<LoanLedgerMovement[]> {
    const rows = await this.#sql.query<{
      at: Date | string;
      sats: string | number;
      owed: boolean | string;
      credit: boolean | string;
      kind: string;
      amount_usd: string | number | null;
      amount_chf: string | number | null;
      amount_eur: string | number | null;
      amount_php: string | number | null;
    }>(
      `SELECT COALESCE(r.recorded_at, m.goal_funded_at, m.created_at) AS at,
              r.sats AS sats,
              (m.account_id = $1::uuid) AS owed,
              (r.payer_account_id = $1::uuid) AS credit,
              'grant' AS kind,
              i.fiat_usd::text AS amount_usd,
              i.fiat_chf::text AS amount_chf,
              i.fiat_eur::text AS amount_eur,
              i.fiat_php::text AS amount_php
       FROM nostr_zap_receipt r
       JOIN message m ON m.id = r.message_id
       LEFT JOIN LATERAL (
         SELECT fiat_usd, fiat_chf, fiat_eur, fiat_php
         FROM nostr_zap_ingest
         WHERE receipt_id = r.event_id
           AND outcome = 'indexed'
           AND message_id = r.message_id
         ORDER BY created_at ASC, id ASC
         LIMIT 1
       ) i ON true
       WHERE m.goal_repayable IS TRUE
         AND r.payer_account_id IS NOT NULL
         AND (m.account_id = $1::uuid OR r.payer_account_id = $1::uuid)
         AND (
           m.goal_funded_at IS NULL
           OR r.recorded_at IS NULL
           OR r.recorded_at <= m.goal_funded_at
         )
         AND (
           m.goal_debt_frozen IS NOT TRUE
           OR EXISTS (
             SELECT 1
             FROM message_credit_payer_snapshot snapshot
             WHERE snapshot.message_id = r.message_id
               AND snapshot.account_id = r.payer_account_id
               AND snapshot.units > 0
           )
         )
       UNION ALL
       SELECT p.paid_at AS at,
              p.due_sats AS sats,
              (m.account_id = $1::uuid) AS owed,
              (p.recipient_account_id = $1::uuid) AS credit,
              'repayment' AS kind,
              NULL::text AS amount_usd,
              NULL::text AS amount_chf,
              NULL::text AS amount_eur,
              NULL::text AS amount_php
       FROM message_repayment p
       JOIN message m ON m.id = p.message_id
       WHERE (m.account_id = $1::uuid OR p.recipient_account_id = $1::uuid)
         AND NOT EXISTS (
           SELECT 1
           FROM message_repayment_part part
           WHERE part.message_id = p.message_id
             AND part.day_index = p.day_index
             AND part.recipient_account_id = p.recipient_account_id
         )
       UNION ALL
       SELECT part.paid_at AS at,
              part.sats AS sats,
              (m.account_id = $1::uuid) AS owed,
              (part.recipient_account_id = $1::uuid) AS credit,
              'repayment' AS kind,
              NULL::text AS amount_usd,
              NULL::text AS amount_chf,
              NULL::text AS amount_eur,
              NULL::text AS amount_php
       FROM message_repayment_part part
       JOIN message m ON m.id = part.message_id
       WHERE m.account_id = $1::uuid OR part.recipient_account_id = $1::uuid`,
      [accountId],
    );
    return rows.map((row) => ({
      at: row.at instanceof Date ? row.at : new Date(row.at),
      sats: Number(row.sats),
      owed: row.owed === true || row.owed === 't',
      credit: row.credit === true || row.credit === 't',
      kind: row.kind === 'repayment' ? 'repayment' : 'grant',
      amountUsd: storedFiatText(row.amount_usd),
      amountChf: storedFiatText(row.amount_chf),
      amountEur: storedFiatText(row.amount_eur),
      amountPhp: storedFiatText(row.amount_php),
    }));
  }

  async markRepaymentPaid(row: {
    messageId: string;
    dayIndex: number;
    recipientAccountId: string;
    dueSats: number;
    paidAt: Date;
  }): Promise<void> {
    await this.withRepaymentLock(row.messageId, row.dayIndex, row.recipientAccountId, (locked) =>
      (locked as PostgresMessageStore).#markRepaymentPaidUnlocked(row),
    );
  }

  async #markRepaymentPaidUnlocked(row: {
    messageId: string;
    dayIndex: number;
    recipientAccountId: string;
    dueSats: number;
    paidAt: Date;
  }): Promise<boolean> {
    const stored = await this.#sql.query<{ due_sats: string | number }>(
      `WITH exact AS (
         SELECT due_sats
         FROM message_repayment
         WHERE message_id = $1::uuid
           AND day_index = $2::integer
           AND recipient_account_id = $3::uuid
           AND due_sats = $4::bigint
       ), inserted AS (
         INSERT INTO message_repayment (
           message_id, day_index, recipient_account_id, due_sats, paid_at
         )
         SELECT $1::uuid, $2::integer, $3::uuid, $4::bigint, $5::timestamptz
         WHERE NOT EXISTS (
           SELECT 1 FROM message_repayment_part
           WHERE message_id = $1::uuid
             AND day_index = $2::integer
             AND recipient_account_id = $3::uuid
         )
         ON CONFLICT (message_id, day_index, recipient_account_id) DO NOTHING
         RETURNING due_sats
       )
       SELECT due_sats FROM exact
       UNION ALL
       SELECT due_sats FROM inserted
       LIMIT 1`,
      [row.messageId, row.dayIndex, row.recipientAccountId, row.dueSats, row.paidAt],
    );
    return stored[0] !== undefined;
  }

  async listRepaymentParts(messageId: string): Promise<RepaymentPartRow[]> {
    const rows = await this.#sql.query<{
      day_index: number;
      recipient_account_id: string;
      part_index: number;
      units: string | number;
      sats: string | number;
      paid_at: Date | string;
    }>(
      `SELECT day_index, recipient_account_id, part_index, units, sats, paid_at
       FROM message_repayment_part
       WHERE message_id = $1::uuid
       ORDER BY day_index ASC, recipient_account_id ASC, part_index ASC`,
      [messageId],
    );
    return rows.map((row) => ({
      messageId,
      dayIndex: Number(row.day_index),
      recipientAccountId: row.recipient_account_id,
      partIndex: Number(row.part_index),
      units: BigInt(row.units),
      sats: Number(row.sats),
      paidAt: row.paid_at instanceof Date ? row.paid_at : new Date(row.paid_at),
    }));
  }

  async withMessageLock<T>(
    messageId: string,
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T> {
    const key = advisoryLockKey(messageId);
    const locked = async (tx: SqlClient): Promise<T> => {
      await tx.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))`, [
        MESSAGE_ADVISORY_LOCK_NAMESPACE,
        key,
      ]);
      return run(new PostgresMessageStore(tx, this.#paymentFiat, true));
    };
    if (this.#transactionScoped) {
      return locked(this.#sql);
    }
    return this.#sql.transaction === undefined ? run(this) : this.#sql.transaction(locked);
  }

  async withAccountLocks<T>(
    accountIds: readonly string[],
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T> {
    const keys = [...new Set(accountIds.map(advisoryLockKey))].sort();
    const locked = async (tx: SqlClient): Promise<T> => {
      for (const key of keys) {
        await tx.query(`SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))`, [
          ACCOUNT_ADVISORY_LOCK_NAMESPACE,
          key,
        ]);
      }
      return run(new PostgresMessageStore(tx, this.#paymentFiat, true));
    };
    if (this.#transactionScoped) {
      return locked(this.#sql);
    }
    return this.#sql.transaction === undefined ? run(this) : this.#sql.transaction(locked);
  }

  withRepaymentLock<T>(
    messageId: string,
    _dayIndex: number,
    _recipientAccountId: string,
    run: (store: MessageStore) => Promise<T>,
  ): Promise<T> {
    return this.withMessageLock(messageId, run);
  }

  async markRepaymentPartPaid(
    row: RepaymentPartRow & { paidAt: Date; shareUnits: bigint },
  ): Promise<RepaymentPartRow | undefined> {
    return this.withRepaymentLock(row.messageId, row.dayIndex, row.recipientAccountId, (locked) =>
      (locked as PostgresMessageStore).#markRepaymentPartPaidUnlocked(row),
    );
  }

  async #markRepaymentPartPaidUnlocked(
    row: RepaymentPartRow & { paidAt: Date; shareUnits: bigint },
  ): Promise<RepaymentPartRow | undefined> {
    const written = await this.#sql.query<{ part_index: number }>(
      `WITH existing AS (
         SELECT COALESCE(SUM(units), 0)::bigint AS units
         FROM message_repayment_part
         WHERE message_id = $1 AND day_index = $2 AND recipient_account_id = $3
       ), inserted AS (
         INSERT INTO message_repayment_part (
           message_id, day_index, recipient_account_id, part_index, units, sats, paid_at
         )
         SELECT $1, $2, $3, $4, $5::bigint, $6::bigint, $7
         WHERE $5::bigint > 0
           AND (SELECT units FROM existing) + $5::bigint <= $8::bigint
           AND NOT EXISTS (
             SELECT 1 FROM message_repayment
             WHERE message_id = $1 AND day_index = $2 AND recipient_account_id = $3
           )
         ON CONFLICT (message_id, day_index, recipient_account_id, part_index) DO NOTHING
         RETURNING part_index
       )
       SELECT part_index FROM inserted`,
      [
        row.messageId,
        row.dayIndex,
        row.recipientAccountId,
        row.partIndex,
        row.units.toString(),
        row.sats,
        row.paidAt,
        row.shareUnits.toString(),
      ],
    );
    if (written[0] === undefined) {
      const existing = await this.#sql.query<{
        units: string | number;
        sats: string | number;
        paid_at: Date | string;
      }>(
        `SELECT units, sats, paid_at
         FROM message_repayment_part
         WHERE message_id = $1 AND day_index = $2 AND recipient_account_id = $3 AND part_index = $4`,
        [row.messageId, row.dayIndex, row.recipientAccountId, row.partIndex],
      );
      const found = existing[0];
      if (
        found === undefined ||
        BigInt(found.units) !== row.units ||
        Number(found.sats) !== row.sats
      ) {
        return undefined;
      }
      return {
        messageId: row.messageId,
        dayIndex: row.dayIndex,
        recipientAccountId: row.recipientAccountId,
        partIndex: row.partIndex,
        units: BigInt(found.units),
        sats: Number(found.sats),
        paidAt: found.paid_at instanceof Date ? found.paid_at : new Date(found.paid_at),
      };
    }
    return { ...row };
  }

  async isClaimOnlyRepaymentInvoice(
    paymentHash: string | null,
    identity: RepaymentInvoiceIdentity,
  ): Promise<boolean> {
    if (paymentHash === null) {
      return false;
    }
    if (identity.kind === 'legacy') {
      const rows = await this.#sql.query<{ claim_only: boolean | string }>(
        `SELECT EXISTS (
           SELECT 1 FROM nostr_zap_payment AS claim
           WHERE claim.payment_hash = $1::text
         ) AND NOT EXISTS (
           SELECT 1 FROM message_repayment AS settled
           WHERE settled.message_id = $2::uuid
             AND settled.day_index = $3::integer
             AND settled.recipient_account_id = $4::uuid
         ) AS claim_only`,
        [
          paymentHash.toLowerCase(),
          identity.messageId,
          identity.dayIndex,
          identity.recipientAccountId,
        ],
      );
      return rows[0]?.claim_only === true || rows[0]?.claim_only === 't';
    }
    const rows = await this.#sql.query<{ claim_only: boolean | string }>(
      `SELECT EXISTS (
         SELECT 1 FROM nostr_zap_payment AS claim
         WHERE claim.payment_hash = $1::text
       ) AND NOT EXISTS (
         SELECT 1 FROM message_repayment_part AS settled
         WHERE settled.message_id = $2::uuid
           AND settled.day_index = $3::integer
           AND settled.recipient_account_id = $4::uuid
           AND settled.part_index = $5::integer
           AND settled.units = $6::bigint
           AND settled.sats = $7::bigint
       ) AS claim_only`,
      [
        paymentHash.toLowerCase(),
        identity.messageId,
        identity.dayIndex,
        identity.recipientAccountId,
        identity.partIndex,
        identity.units.toString(),
        identity.sats,
      ],
    );
    return rows[0]?.claim_only === true || rows[0]?.claim_only === 't';
  }

  settleRepaymentPayment(
    paymentHash: string,
    receiptEventId: string,
    claimedAt: Date,
    settlement: RepaymentSettlement,
    requireExactPartSats = false,
  ): Promise<boolean> {
    return this.withMessageLock(settlement.messageId, (locked) =>
      locked.settleRepaymentPaymentLocked(
        paymentHash,
        receiptEventId,
        claimedAt,
        settlement,
        requireExactPartSats,
      ),
    );
  }

  async settleRepaymentPaymentLocked(
    paymentHash: string,
    receiptEventId: string,
    claimedAt: Date,
    settlement: RepaymentSettlement,
    requireExactPartSats = false,
  ): Promise<boolean> {
    if (
      settlement.kind === 'part' &&
      requireExactPartSats &&
      settlement.sats !== Number(settlement.units)
    ) {
      return false;
    }
    const claim = await this.#claimZapPayment(paymentHash, receiptEventId, claimedAt);
    if (claim === 'conflict') {
      return false;
    }
    if (settlement.kind === 'legacy') {
      const stored = await this.#markRepaymentPaidUnlocked(settlement);
      if (!stored) {
        if (
          claim === 'existing' &&
          !(await this.isClaimOnlyRepaymentInvoice(
            paymentHash,
            repaymentInvoiceIdentity(settlement),
          ))
        ) {
          return true;
        }
        if (claim === 'inserted') {
          await this.#sql.execute(
            `DELETE FROM nostr_zap_payment
             WHERE payment_hash = $1::text AND receipt_event_id = $2::text`,
            [paymentHash.toLowerCase(), receiptEventId],
          );
        }
        logEvent('repayment.settlement.conflict', {
          messageId: settlement.messageId,
          dayIndex: settlement.dayIndex,
        });
        return false;
      }
    } else {
      const stored = await this.#markRepaymentPartPaidUnlocked(settlement);
      if (stored === undefined) {
        if (
          claim === 'existing' &&
          !(await this.isClaimOnlyRepaymentInvoice(
            paymentHash,
            repaymentInvoiceIdentity(settlement),
          ))
        ) {
          return true;
        }
        if (claim === 'inserted') {
          await this.#sql.execute(
            `DELETE FROM nostr_zap_payment
             WHERE payment_hash = $1::text AND receipt_event_id = $2::text`,
            [paymentHash.toLowerCase(), receiptEventId],
          );
        }
        logEvent('repayment.settlement.conflict', {
          messageId: settlement.messageId,
          dayIndex: settlement.dayIndex,
          partIndex: settlement.partIndex,
        });
        return false;
      }
    }
    return true;
  }

  async closeCredit(
    messageId: string,
    _at: Date,
    alreadyLocked = false,
  ): Promise<{ fundedAt: Date; closedAt: Date } | undefined> {
    if (alreadyLocked) {
      return this.#closeCreditUnlocked(messageId);
    }
    return this.withMessageLock(messageId, (locked) =>
      (locked as PostgresMessageStore).#closeCreditUnlocked(messageId),
    );
  }

  async #closeCreditUnlocked(
    messageId: string,
  ): Promise<{ fundedAt: Date; closedAt: Date } | undefined> {
    const rows = await this.#sql.query<{
      goal_funded_at: Date | string;
      goal_closed_at: Date | string;
    }>(
      `WITH current AS MATERIALIZED (
         SELECT id, goal_funded_at, goal_closed_at, goal_currency
         FROM message
         WHERE id = $1::uuid
           AND goal_repayable IS TRUE
           AND goal_term_days IS NOT NULL
         FOR UPDATE
       ), boundary AS MATERIALIZED (
         SELECT id, goal_funded_at, goal_currency,
                COALESCE(goal_closed_at, clock_timestamp()) AS close_at,
                goal_funded_at IS NULL
                  AND goal_currency IN ('USD','CHF','EUR','PHP') AS freeze_snapshot
         FROM current
       ), updated AS (
         UPDATE message AS target
         SET goal_funded_at = COALESCE(target.goal_funded_at, boundary.close_at),
             goal_closed_at = COALESCE(target.goal_closed_at, boundary.close_at),
             goal_debt_frozen = target.goal_debt_frozen OR boundary.freeze_snapshot
         FROM boundary
         WHERE target.id = boundary.id
         RETURNING target.id, target.goal_funded_at, target.goal_closed_at,
                   target.goal_currency, boundary.freeze_snapshot
       ), snapshot AS (
         INSERT INTO message_credit_payer_snapshot (message_id, account_id, currency, units)
         SELECT updated.id, receipt.payer_account_id, updated.goal_currency,
                (COALESCE(SUM(
                  CASE updated.goal_currency
                    WHEN 'USD' THEN ingest.fiat_usd
                    WHEN 'CHF' THEN ingest.fiat_chf
                    WHEN 'EUR' THEN ingest.fiat_eur
                    WHEN 'PHP' THEN ingest.fiat_php
                  END
                ), 0) * 100)::bigint
         FROM updated
         JOIN nostr_zap_receipt AS receipt ON receipt.message_id = updated.id
         LEFT JOIN LATERAL (
           SELECT fiat_usd, fiat_chf, fiat_eur, fiat_php
           FROM nostr_zap_ingest
           WHERE receipt_id = receipt.event_id
             AND outcome = 'indexed'
             AND message_id = receipt.message_id
           ORDER BY created_at ASC, id ASC
           LIMIT 1
         ) AS ingest ON true
         WHERE updated.freeze_snapshot
           AND receipt.payer_account_id IS NOT NULL
           AND (
             receipt.recorded_at IS NULL
             OR receipt.recorded_at <= updated.goal_closed_at
           )
         GROUP BY updated.id, receipt.payer_account_id, updated.goal_currency
         ON CONFLICT (message_id, account_id) DO NOTHING
         RETURNING 1
       )
       SELECT goal_funded_at, goal_closed_at,
              (SELECT COUNT(*) FROM snapshot) AS snapshot_count
       FROM updated`,
      [messageId],
    );
    const row = rows[0];
    if (row === undefined) {
      return undefined;
    }
    return {
      fundedAt:
        row.goal_funded_at instanceof Date ? row.goal_funded_at : new Date(row.goal_funded_at),
      closedAt:
        row.goal_closed_at instanceof Date ? row.goal_closed_at : new Date(row.goal_closed_at),
    };
  }

  /**
   * Claim a lowercase payment hash once, allowing only its stored receipt id
   * to re-claim it.
   *
   * @param paymentHash - BOLT11 payment hash; stored lowercase.
   * @param receiptEventId - Kind:9735 or synthetic receipt event id.
   * @param at - Claim creation time.
   * @returns `true` for a new or same-owner claim; `false` for another owner.
   * @throws Propagates SQL insert and lookup failures.
   */
  async claimZapPayment(paymentHash: string, receiptEventId: string, at: Date): Promise<boolean> {
    return (await this.#claimZapPayment(paymentHash, receiptEventId, at)) !== 'conflict';
  }

  async #claimZapPayment(
    paymentHash: string,
    receiptEventId: string,
    at: Date,
  ): Promise<'inserted' | 'existing' | 'conflict'> {
    const normalizedHash = paymentHash.toLowerCase();
    const inserted = await this.#sql.query<{ receipt_event_id: string }>(
      `INSERT INTO nostr_zap_payment (payment_hash, receipt_event_id, created_at)
       VALUES ($1::text, $2::text, $3::timestamptz)
       ON CONFLICT (payment_hash) DO NOTHING
       RETURNING receipt_event_id`,
      [normalizedHash, receiptEventId, at],
    );
    if (inserted[0] !== undefined) {
      return 'inserted';
    }
    const rows = await this.#sql.query<{ receipt_event_id: string }>(
      `SELECT receipt_event_id
       FROM nostr_zap_payment
       WHERE payment_hash = $1::text`,
      [normalizedHash],
    );
    return rows[0]?.receipt_event_id === receiptEventId ? 'existing' : 'conflict';
  }

  /**
   * Receipt event id that owns a payment hash claim, without claiming it.
   *
   * @param paymentHash - BOLT11 payment hash (any case).
   * @returns The owning receipt event id, or `undefined` when unclaimed.
   * @throws Propagates SQL failures.
   */
  async zapPaymentReceiptId(paymentHash: string): Promise<string | undefined> {
    const rows = await this.#sql.query<{ receipt_event_id: string }>(
      `SELECT receipt_event_id
       FROM nostr_zap_payment
       WHERE payment_hash = $1::text`,
      [paymentHash.toLowerCase()],
    );
    return rows[0]?.receipt_event_id;
  }

  async recordZapReceipt(
    receiptEventId: string,
    messageId: string,
    sats: number,
    delta: FiatAmounts | null,
    alreadyLocked = false,
    settlement?: ZapReceiptSettlement,
  ): Promise<boolean> {
    if (alreadyLocked) {
      return this.#recordZapReceiptUnlocked(receiptEventId, messageId, sats, delta, settlement);
    }
    return this.withMessageLock(messageId, (locked) =>
      (locked as PostgresMessageStore).#recordZapReceiptUnlocked(
        receiptEventId,
        messageId,
        sats,
        delta,
        settlement,
      ),
    );
  }

  async #recordZapReceiptUnlocked(
    receiptEventId: string,
    messageId: string,
    sats: number,
    delta: FiatAmounts | null,
    settlement?: ZapReceiptSettlement,
  ): Promise<boolean> {
    const ingest = settlement?.ingest;
    const ingestParams: readonly unknown[] =
      ingest === undefined
        ? [null, null, null, null, null, null, null, null, null, null, null, null, null, null]
        : [
            ingest.id,
            ingest.createdAt,
            ingest.receiptId,
            ingest.noteEventId,
            ingest.messageId,
            ingest.outcome,
            ingest.reason,
            ingest.amountSats,
            ingest.receiptPubkey,
            ingest.receipt,
            ingest.amountUsd,
            ingest.amountChf,
            ingest.amountEur,
            ingest.amountPhp,
          ];
    let inserted: { event_id: string }[];
    try {
      inserted = await this.#sql.query<{ event_id: string }>(
        `WITH settled_at AS (
         SELECT clock_timestamp() AS at
       ), inserted AS (
         INSERT INTO nostr_zap_receipt (
           event_id, message_id, sats, recorded_at, payer_account_id, comment
         )
         SELECT $1::text, $2::uuid, $3::bigint, settled_at.at,
                $8::uuid, COALESCE($9::text, '')
         FROM settled_at
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id, message_id, sats
       ), ingest AS (
         INSERT INTO nostr_zap_ingest (
           id, created_at, receipt_id, note_event_id, message_id,
           outcome, reason, amount_sats, receipt_pubkey, receipt,
           fiat_usd, fiat_chf, fiat_eur, fiat_php
         )
         SELECT $10::uuid, $11::timestamptz, $12::text, $13::text, $14::uuid,
                $15::text, $16::text, $17::bigint, $18::text, $19::jsonb,
                $20::numeric, $21::numeric, $22::numeric, $23::numeric
         FROM inserted
         WHERE $10::uuid IS NOT NULL
       )
       UPDATE message
       SET sats = CASE
             WHEN message.parent_id IS NULL THEN message.sats + inserted.sats
             ELSE message.sats
           END,
           received_sats = CASE
             WHEN message.parent_id IS NOT NULL THEN message.received_sats + inserted.sats
             ELSE message.received_sats
           END,
           fiat_usd = CASE
             WHEN message.parent_id IS NOT NULL THEN message.fiat_usd
             WHEN inserted.sats = 0 THEN message.fiat_usd
             WHEN $4::numeric IS NULL THEN message.fiat_usd
             WHEN message.fiat_usd IS NULL THEN $4::numeric
             ELSE message.fiat_usd + $4::numeric
           END,
           received_fiat_usd = CASE
             WHEN message.parent_id IS NULL THEN message.received_fiat_usd
             WHEN inserted.sats = 0 THEN message.received_fiat_usd
             WHEN $4::numeric IS NULL THEN message.received_fiat_usd
             WHEN message.received_fiat_usd IS NULL THEN $4::numeric
             ELSE message.received_fiat_usd + $4::numeric
           END,
           fiat_chf = CASE
             WHEN message.parent_id IS NOT NULL THEN message.fiat_chf
             WHEN inserted.sats = 0 THEN message.fiat_chf
             WHEN $5::numeric IS NULL THEN message.fiat_chf
             WHEN message.fiat_chf IS NULL THEN $5::numeric
             ELSE message.fiat_chf + $5::numeric
           END,
           received_fiat_chf = CASE
             WHEN message.parent_id IS NULL THEN message.received_fiat_chf
             WHEN inserted.sats = 0 THEN message.received_fiat_chf
             WHEN $5::numeric IS NULL THEN message.received_fiat_chf
             WHEN message.received_fiat_chf IS NULL THEN $5::numeric
             ELSE message.received_fiat_chf + $5::numeric
           END,
           fiat_eur = CASE
             WHEN message.parent_id IS NOT NULL THEN message.fiat_eur
             WHEN inserted.sats = 0 THEN message.fiat_eur
             WHEN $6::numeric IS NULL THEN message.fiat_eur
             WHEN message.fiat_eur IS NULL THEN $6::numeric
             ELSE message.fiat_eur + $6::numeric
           END,
           received_fiat_eur = CASE
             WHEN message.parent_id IS NULL THEN message.received_fiat_eur
             WHEN inserted.sats = 0 THEN message.received_fiat_eur
             WHEN $6::numeric IS NULL THEN message.received_fiat_eur
             WHEN message.received_fiat_eur IS NULL THEN $6::numeric
             ELSE message.received_fiat_eur + $6::numeric
           END,
           fiat_php = CASE
             WHEN message.parent_id IS NOT NULL THEN message.fiat_php
             WHEN inserted.sats = 0 THEN message.fiat_php
             WHEN $7::numeric IS NULL THEN message.fiat_php
             WHEN message.fiat_php IS NULL THEN $7::numeric
             ELSE message.fiat_php + $7::numeric
           END,
           received_fiat_php = CASE
             WHEN message.parent_id IS NULL THEN message.received_fiat_php
             WHEN inserted.sats = 0 THEN message.received_fiat_php
             WHEN $7::numeric IS NULL THEN message.received_fiat_php
             WHEN message.received_fiat_php IS NULL THEN $7::numeric
             ELSE message.received_fiat_php + $7::numeric
           END,
           goal_funded_at = CASE
             WHEN message.parent_id IS NOT NULL THEN message.goal_funded_at
             WHEN message.goal_repayable IS TRUE
              AND message.goal_funded_at IS NULL
              AND ${goalReachedSql('message', {
                sats: 'inserted.sats',
                usd: '$4::numeric',
                chf: '$5::numeric',
                eur: '$6::numeric',
                php: '$7::numeric',
              })}
             THEN (SELECT at FROM settled_at)
             ELSE message.goal_funded_at
           END
       FROM inserted
       WHERE message.id = inserted.message_id
       RETURNING inserted.event_id`,
        [
          receiptEventId,
          messageId,
          sats,
          delta?.usd ?? null,
          delta?.chf ?? null,
          delta?.eur ?? null,
          delta?.php ?? null,
          settlement?.payerAccountId ?? null,
          settlement?.comment ?? null,
          ...ingestParams,
        ],
      );
    } catch (error: unknown) {
      if (ingest === undefined) {
        throw error;
      }
      throw new ZapIngestRecordError(error);
    }
    return inserted[0] !== undefined;
  }

  async recordInvoiceAttempt(row: MessageInvoiceAttempt): Promise<void> {
    await this.#sql.execute(
      `INSERT INTO message_invoice (
         id, created_at, message_id, payer_account_id, author_account_id,
         amount_sats, lightning_address, zap_request, result, http_status,
         pr, payment_hash, description, description_hash, is_nip57_invoice,
         lnurl_response, conversation_id, conversation_message_id,
         fiat_pinned, fiat_usd, fiat_chf, fiat_eur, fiat_php, heart, fiat_spot_checked
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,
         $19,$20::numeric,$21::numeric,$22::numeric,$23::numeric,$24,$25
       )`,
      [
        row.id,
        row.createdAt,
        row.messageId,
        row.payerAccountId,
        row.authorAccountId,
        row.amountSats,
        row.lightningAddress,
        row.zapRequest,
        row.result,
        row.httpStatus,
        row.pr,
        row.paymentHash,
        row.description,
        row.descriptionHash,
        row.isNip57Invoice,
        row.lnurlResponse,
        row.conversationId,
        row.conversationMessageId,
        row.fiatPinned === true,
        row.amountUsd ?? null,
        row.amountChf ?? null,
        row.amountEur ?? null,
        row.amountPhp ?? null,
        row.heart === true,
        row.fiatSpotChecked === true,
      ],
    );
  }

  /**
   * Count claimed hearts with one join of `message_invoice` to
   * `nostr_zap_payment`. Only well-formed UUIDs go into `$1::uuid[]`.
   *
   * @param messageIds - Forum message ids to count.
   * @param viewerAccountId - Session account id, or `null` when unsigned.
   * @returns Per-id `{ heartCount, hearted }`. Missing ids have no entry.
   */
  async heartStats(
    messageIds: readonly string[],
    viewerAccountId: string | null,
  ): Promise<Map<string, { heartCount: number; hearted: boolean }>> {
    if (messageIds.length === 0) {
      return new Map();
    }
    const uuids = messageIds.filter((id) => UUID_RE.test(id));
    if (uuids.length === 0) {
      return new Map();
    }
    const rows = await this.#sql.query<{
      message_id: string;
      heart_count: number | string;
      hearted: boolean | string | null;
    }>(
      `SELECT i.message_id,
              COUNT(*)::int AS heart_count,
              BOOL_OR($2::uuid IS NOT NULL AND i.payer_account_id = $2::uuid) AS hearted
       FROM message_invoice i
       INNER JOIN nostr_zap_payment p
         ON p.payment_hash = lower(i.payment_hash)
       WHERE i.heart = true
         AND i.result = 'ok'
         AND i.payment_hash IS NOT NULL
         AND i.message_id = ANY($1::uuid[])
       GROUP BY i.message_id`,
      [postgresTextArrayLiteral(uuids), viewerAccountId],
    );
    const stats = new Map<string, { heartCount: number; hearted: boolean }>();
    for (const row of rows) {
      stats.set(row.message_id, {
        heartCount: Number(row.heart_count),
        hearted: row.hearted === true || row.hearted === 't',
      });
    }
    return stats;
  }

  /**
   * Claimed hearts on one message with one join to `account`, newest first.
   *
   * @param messageId - Forum message id to read.
   * @returns One entry per claimed heart invoice, capped at 200.
   */
  async heartSenders(messageId: string): Promise<HeartSender[]> {
    if (!UUID_RE.test(messageId)) {
      return [];
    }
    const rows = await this.#sql.query<{
      account_id: string;
      name: string | null;
      username: string | null;
      role: AccountRole | null;
      amount_sats: string | number;
      fiat_usd: string | number | null;
      fiat_chf: string | number | null;
      fiat_eur: string | number | null;
      fiat_php: string | number | null;
      created_at: Date | string;
    }>(
      `SELECT i.payer_account_id AS account_id,
              a.name,
              a.username,
              a.role,
              i.amount_sats,
              CASE WHEN i.fiat_pinned THEN i.fiat_usd::text END AS fiat_usd,
              CASE WHEN i.fiat_pinned THEN i.fiat_chf::text END AS fiat_chf,
              CASE WHEN i.fiat_pinned THEN i.fiat_eur::text END AS fiat_eur,
              CASE WHEN i.fiat_pinned THEN i.fiat_php::text END AS fiat_php,
              i.created_at
       FROM message_invoice i
       INNER JOIN nostr_zap_payment p
         ON p.payment_hash = lower(i.payment_hash)
       LEFT JOIN account a
         ON a.id = i.payer_account_id
       WHERE i.heart = true
         AND i.result = 'ok'
         AND i.payment_hash IS NOT NULL
         AND i.message_id = $1
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT 200`,
      [messageId],
    );
    return rows.map((row) => ({
      accountId: row.account_id,
      name: row.name,
      ...(row.username === null ? {} : { username: row.username }),
      ...(row.role === null ? {} : { role: row.role }),
      sats: Number(row.amount_sats),
      amountUsd: row.fiat_usd === null ? null : String(row.fiat_usd),
      amountChf: row.fiat_chf === null ? null : String(row.fiat_chf),
      amountEur: row.fiat_eur === null ? null : String(row.fiat_eur),
      amountPhp: row.fiat_php === null ? null : String(row.fiat_php),
      createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    }));
  }

  async listInvoiceAttempts(limit: number): Promise<MessageInvoiceAttempt[]> {
    const rows = await this.#sql.query<MessageInvoiceSqlRow>(
      `SELECT id, created_at, message_id, payer_account_id, author_account_id,
              amount_sats, lightning_address, zap_request, result, http_status,
              pr, payment_hash, description, description_hash, is_nip57_invoice,
              lnurl_response, conversation_id, conversation_message_id,
              fiat_pinned, fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php, heart, fiat_spot_checked
       FROM message_invoice
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapInvoiceAttemptRow(row));
  }

  async listRecentOkInvoiceAttempts(since: Date, limit: number): Promise<MessageInvoiceAttempt[]> {
    const rows = await this.#sql.query<MessageInvoiceSqlRow>(
      `SELECT id, created_at, message_id, payer_account_id, author_account_id,
              amount_sats, lightning_address, zap_request, result, http_status,
              pr, payment_hash, description, description_hash, is_nip57_invoice,
              lnurl_response, conversation_id, conversation_message_id,
              fiat_pinned, fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php, heart, fiat_spot_checked
       FROM message_invoice
       WHERE result = 'ok' AND created_at >= $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [since, limit],
    );
    return rows.map((row) => mapInvoiceAttemptRow(row));
  }

  async recordZapIngest(row: ZapIngestRow): Promise<void> {
    await this.#sql.execute(
      `INSERT INTO nostr_zap_ingest (
         id, created_at, receipt_id, note_event_id, message_id,
         outcome, reason, amount_sats, receipt_pubkey, receipt,
         fiat_usd, fiat_chf, fiat_eur, fiat_php
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::numeric,$12::numeric,$13::numeric,$14::numeric
       )`,
      [
        row.id,
        row.createdAt,
        row.receiptId,
        row.noteEventId,
        row.messageId,
        row.outcome,
        row.reason,
        row.amountSats,
        row.receiptPubkey,
        row.receipt,
        row.amountUsd ?? null,
        row.amountChf ?? null,
        row.amountEur ?? null,
        row.amountPhp ?? null,
      ],
    );
  }

  async listZapIngests(limit: number): Promise<ZapIngestRow[]> {
    const rows = await this.#sql.query<ZapIngestSqlRow>(
      `SELECT id, created_at, receipt_id, note_event_id, message_id,
              outcome, reason, amount_sats, receipt_pubkey, receipt,
              fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php
       FROM nostr_zap_ingest
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapZapIngestRow(row));
  }

  async listExtraPhotoMeta(limit: number): Promise<
    Array<{
      messageId: string;
      idx: number;
      photoContentType: string;
      bytes: number;
      photoTakenAt: string | null;
    }>
  > {
    const rows = await this.#sql.query<{
      message_id: string;
      idx: number | string;
      photo_content_type: string;
      bytes: number | string;
      photo_taken_at?: string | null;
      video_taken_at?: string | null;
    }>(
      `SELECT message_id, idx, photo_content_type, octet_length(photo) AS bytes, photo_taken_at
       FROM message_extra_photo
       ORDER BY (SELECT created_at FROM message m WHERE m.id = message_extra_photo.message_id) DESC NULLS LAST,
                idx ASC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      messageId: row.message_id,
      idx: Number(row.idx),
      photoContentType: row.photo_content_type,
      bytes: Number(row.bytes),
      photoTakenAt: typeof row.photo_taken_at === 'string' ? row.photo_taken_at : null,
    }));
  }

  async listZapReceipts(limit: number): Promise<ZapReceiptDumpRow[]> {
    const rows = await this.#sql.query<{
      event_id: string;
      message_id: string;
      sats: number | string;
      payer_account_id: string | null;
      payer_pubkey: string | null;
      zap_request_id: string | null;
      gift_reply_id: string | null;
      comment: string | null;
    }>(
      `SELECT event_id, message_id, sats, payer_account_id, payer_pubkey, zap_request_id,
              gift_reply_id, comment
       FROM nostr_zap_receipt
       ORDER BY event_id DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      eventId: row.event_id,
      messageId: row.message_id,
      sats: Number(row.sats),
      payerAccountId: row.payer_account_id,
      payerPubkey: row.payer_pubkey,
      zapRequestId: row.zap_request_id,
      giftReplyId: row.gift_reply_id,
      comment: row.comment ?? '',
    }));
  }

  async listZapPayments(
    limit: number,
  ): Promise<Array<{ paymentHash: string; receiptEventId: string; createdAt: string }>> {
    const rows = await this.#sql.query<{
      payment_hash: string;
      receipt_event_id: string;
      created_at: Date | string;
    }>(
      `SELECT payment_hash, receipt_event_id, created_at
       FROM nostr_zap_payment
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      paymentHash: row.payment_hash,
      receiptEventId: row.receipt_event_id,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : new Date(row.created_at).toISOString(),
    }));
  }

  async listInvoiceAttemptsForPayer(payerAccountId: string): Promise<MessageInvoiceAttempt[]> {
    const rows = await this.#sql.query<MessageInvoiceSqlRow>(
      `SELECT id, created_at, message_id, payer_account_id, author_account_id,
              amount_sats, lightning_address, zap_request, result, http_status,
              pr, payment_hash, description, description_hash, is_nip57_invoice,
              lnurl_response, conversation_id, conversation_message_id,
              fiat_pinned, fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php, heart, fiat_spot_checked
       FROM message_invoice
       WHERE payer_account_id = $1
       ORDER BY created_at DESC, id DESC`,
      [payerAccountId],
    );
    return rows.map((row) => mapInvoiceAttemptRow(row));
  }

  async listInvoiceAttemptsForMessage(messageId: string): Promise<MessageInvoiceAttempt[]> {
    const rows = await this.#sql.query<MessageInvoiceSqlRow>(
      `SELECT id, created_at, message_id, payer_account_id, author_account_id,
              amount_sats, lightning_address, zap_request, result, http_status,
              pr, payment_hash, description, description_hash, is_nip57_invoice,
              lnurl_response, conversation_id, conversation_message_id,
              fiat_pinned, fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php, heart, fiat_spot_checked
       FROM message_invoice
       WHERE message_id = $1::uuid
       ORDER BY created_at DESC, id DESC`,
      [messageId],
    );
    return rows.map((row) => mapInvoiceAttemptRow(row));
  }

  async listIndexedZapIngests(): Promise<ZapIngestRow[]> {
    const rows = await this.#sql.query<ZapIngestSqlRow>(
      `SELECT id, created_at, receipt_id, note_event_id, message_id,
              outcome, reason, amount_sats, receipt_pubkey, receipt,
              fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php
       FROM nostr_zap_ingest
       WHERE outcome = 'indexed'
       ORDER BY created_at DESC, id DESC`,
    );
    return rows.map((row) => mapZapIngestRow(row));
  }

  async listUnattributedIndexedReceipts(
    limit: number,
    before?: { createdAt: Date; eventId: string },
  ): Promise<UnattributedIndexedReceipt[]> {
    const beforeClause =
      before === undefined ? '' : '\n         AND (i.created_at, r.event_id) < ($2, $3)';
    const params: unknown[] =
      before === undefined ? [limit] : [limit, before.createdAt, before.eventId];
    const rows = await this.#sql.query<{
      event_id: string;
      message_id: string;
      sats: string | number;
      created_at: Date | string;
      receipt: Record<string, unknown> | string;
    }>(
      `SELECT r.event_id, r.message_id, r.sats, i.created_at, i.receipt
       FROM nostr_zap_receipt r
       JOIN LATERAL (
         SELECT created_at, receipt
         FROM nostr_zap_ingest
         WHERE receipt_id = r.event_id AND outcome = 'indexed'
         ORDER BY created_at DESC, id DESC
         LIMIT 1
       ) i ON true
       WHERE r.payer_account_id IS NULL AND r.payer_pubkey IS NULL
         AND r.zap_request_id IS NULL AND r.gift_reply_id IS NULL${beforeClause}
       ORDER BY i.created_at DESC, r.event_id DESC
       LIMIT $1`,
      params,
    );
    return rows.map((row) => ({
      receiptEventId: row.event_id,
      messageId: row.message_id,
      sats: Number(row.sats),
      createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
      receipt: parseJsonObject(row.receipt) ?? {},
    }));
  }

  /**
   * Every `message` row for `account_id`, including hidden notes and replies.
   * Newest-first, no `LIMIT`.
   *
   * @param accountId - Author account id (`$1`).
   * @returns Mapped rows.
   */
  async listAuthoredMessages(accountId: string): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS} FROM message WHERE account_id = $1 ORDER BY created_at DESC, id DESC`,
      [accountId],
    );
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Live top-level repayable notes with a term, a funded time, and an author.
   * A plan that is already fully paid is included. No `LIMIT`.
   *
   * @returns Mapped rows.
   */
  async listFundedCredits(): Promise<MessageRow[]> {
    const rows = await this.#sql.query<MessageSqlRow>(
      `SELECT ${MESSAGE_SELECT_COLUMNS} FROM message
       WHERE parent_id IS NULL AND deleted_at IS NULL AND goal_repayable IS TRUE
         AND goal_term_days IS NOT NULL AND goal_funded_at IS NOT NULL
         AND account_id IS NOT NULL`,
    );
    return rows.map((row) => mapMessageRow(row));
  }

  async findOkInvoiceByPaymentHash(
    paymentHash: string,
  ): Promise<MessageInvoiceAttempt | undefined> {
    const rows = await this.#sql.query<MessageInvoiceSqlRow>(
      `SELECT id, created_at, message_id, payer_account_id, author_account_id,
              amount_sats, lightning_address, zap_request, result, http_status,
              pr, payment_hash, description, description_hash, is_nip57_invoice,
              lnurl_response, conversation_id, conversation_message_id,
              fiat_pinned, fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php, heart, fiat_spot_checked
       FROM message_invoice
       WHERE payment_hash = $1 AND result = 'ok'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [paymentHash],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapInvoiceAttemptRow(row);
  }

  async findOkInvoiceByDescription(
    messageId: string,
    description: string,
  ): Promise<MessageInvoiceAttempt | undefined> {
    const rows = await this.#sql.query<MessageInvoiceSqlRow>(
      `SELECT id, created_at, message_id, payer_account_id, author_account_id,
              amount_sats, lightning_address, zap_request, result, http_status,
              pr, payment_hash, description, description_hash, is_nip57_invoice,
              lnurl_response, conversation_id, conversation_message_id,
              fiat_pinned, fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php, heart, fiat_spot_checked
       FROM message_invoice
       WHERE message_id = $1 AND description = $2 AND result = 'ok' AND pr IS NOT NULL
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [messageId, description],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapInvoiceAttemptRow(row);
  }

  async findOkInvoiceByPr(pr: string): Promise<MessageInvoiceAttempt | undefined> {
    const rows = await this.#sql.query<MessageInvoiceSqlRow>(
      `SELECT id, created_at, message_id, payer_account_id, author_account_id,
              amount_sats, lightning_address, zap_request, result, http_status,
              pr, payment_hash, description, description_hash, is_nip57_invoice,
              lnurl_response, conversation_id, conversation_message_id,
              fiat_pinned, fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
              fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php, heart, fiat_spot_checked
       FROM message_invoice
       WHERE pr = $1 AND result = 'ok'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [pr],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapInvoiceAttemptRow(row);
  }

  async listOpenConversationZapEventIds(): Promise<
    ReadonlyArray<{ eventId: string; conversationMessageId: string }>
  > {
    const rows = await this.#sql.query<
      Pick<MessageInvoiceSqlRow, 'zap_request' | 'conversation_message_id'>
    >(
      `SELECT zap_request, conversation_message_id
       FROM message_invoice
       WHERE result = 'ok' AND conversation_id IS NOT NULL AND conversation_message_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM conversation_message m WHERE m.id = message_invoice.conversation_message_id)`,
    );
    const listed: { eventId: string; conversationMessageId: string }[] = [];
    for (const row of rows) {
      const eventId = zapRequestEventId(parseJsonObject(row.zap_request));
      if (eventId === null) {
        continue;
      }
      const conversationMessageId = row.conversation_message_id;
      if (conversationMessageId === undefined || conversationMessageId === null) {
        continue;
      }
      listed.push({ eventId, conversationMessageId });
    }
    return listed;
  }

  async attributeZapReceipt(
    receiptEventId: string,
    attribution: { payerPubkey: string; zapRequestId: string; comment: string },
  ): Promise<boolean> {
    try {
      const rows = await this.#sql.query<{ event_id: string }>(
        `UPDATE nostr_zap_receipt
         SET payer_pubkey = lower($2), zap_request_id = $3, comment = $4
         WHERE event_id = $1
           AND (zap_request_id IS NULL OR zap_request_id = $3)
           AND NOT EXISTS (
             SELECT 1 FROM nostr_zap_receipt other
             WHERE other.zap_request_id = $3 AND other.event_id <> $1
           )
         RETURNING event_id`,
        [receiptEventId, attribution.payerPubkey, attribution.zapRequestId, attribution.comment],
      );
      return rows[0] !== undefined;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  async recordZapper(pubkey: string, receiptEventId: string, at: Date): Promise<void> {
    await this.#sql.execute(
      `INSERT INTO nostr_zapper (pubkey, receipt_event_id, created_at)
       VALUES (lower($1), $2, $3)
       ON CONFLICT (pubkey) DO NOTHING`,
      [pubkey, receiptEventId, at],
    );
  }

  async listZapperPubkeys(): Promise<string[]> {
    const rows = await this.#sql.query<{ pubkey: string }>(`SELECT pubkey FROM nostr_zapper`);
    return rows.map((row) => row.pubkey);
  }

  /**
   * Whether one external pubkey is a recorded zapper (has the read-visibility entitlement).
   *
   * @param pubkey - External author pubkey, compared case-insensitively.
   * @returns `true` when a zapper entitlement row exists for that pubkey.
   */
  async isZapperPubkey(pubkey: string): Promise<boolean> {
    const rows = await this.#sql.query<Record<string, unknown>>(
      `SELECT 1 FROM nostr_zapper WHERE pubkey = $1 LIMIT 1`,
      [pubkey.toLowerCase()],
    );
    return rows[0] !== undefined;
  }

  async listZappers(limit: number): Promise<NostrZapperRow[]> {
    const rows = await this.#sql.query<{
      pubkey: string;
      receipt_event_id: string;
      created_at: Date | string;
    }>(
      `SELECT pubkey, receipt_event_id, created_at
       FROM nostr_zapper
       ORDER BY created_at DESC, pubkey DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      pubkey: row.pubkey,
      receiptEventId: row.receipt_event_id,
      createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    }));
  }

  async blockPubkeyAndHideRows(
    pubkey: string,
    at: Date,
    byAccountId: string,
    messageId: string,
  ): Promise<number> {
    const rows = await this.#sql.query<{ id: string }>(
      `WITH blocked AS (
         INSERT INTO nostr_blocked_pubkey (pubkey, blocked_at, blocked_by, message_id)
         VALUES (lower($1), $2, $3, $4)
         ON CONFLICT (pubkey) DO NOTHING
       ), hidden AS (
         UPDATE message
         SET deleted_at = $2, deleted_by = $3
         WHERE deleted_at IS NULL AND account_id IS NULL AND lower(author_pubkey) = lower($1)
         RETURNING id
       )
       SELECT id FROM hidden`,
      [pubkey, at, byAccountId, messageId],
    );
    return rows.length;
  }

  async unblockPubkeyByMessage(messageId: string): Promise<boolean> {
    const rows = await this.#sql.query<{ pubkey: string }>(
      `DELETE FROM nostr_blocked_pubkey WHERE message_id = $1 RETURNING pubkey`,
      [messageId],
    );
    return rows[0] !== undefined;
  }

  async isPubkeyBlocked(pubkey: string): Promise<boolean> {
    const rows = await this.#sql.query<Record<string, unknown>>(
      `SELECT 1 FROM nostr_blocked_pubkey WHERE pubkey = $1 LIMIT 1`,
      [pubkey.toLowerCase()],
    );
    return rows[0] !== undefined;
  }

  async listBlockedPubkeys(): Promise<string[]> {
    const rows = await this.#sql.query<{ pubkey: string }>(
      `SELECT pubkey FROM nostr_blocked_pubkey`,
    );
    return rows.map((row) => row.pubkey);
  }

  async listBlockedPubkeyRows(limit: number): Promise<NostrBlockedPubkeyRow[]> {
    const rows = await this.#sql.query<{
      pubkey: string;
      blocked_at: Date | string;
      blocked_by: string;
      message_id: string;
    }>(
      `SELECT pubkey, blocked_at, blocked_by, message_id
       FROM nostr_blocked_pubkey
       ORDER BY blocked_at DESC, pubkey DESC
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      pubkey: row.pubkey,
      blockedAt: row.blocked_at instanceof Date ? row.blocked_at : new Date(row.blocked_at),
      blockedBy: row.blocked_by,
      messageId: row.message_id,
    }));
  }

  async updateZapReceiptGift(receiptEventId: string, patch: ZapReceiptGiftPatch): Promise<void> {
    const assignments: string[] = [];
    const changes: string[] = [];
    const params: unknown[] = [receiptEventId];
    const assign = (column: string, value: unknown): void => {
      params.push(value);
      assignments.push(`${column} = $${params.length}`);
      changes.push(`${column} IS DISTINCT FROM $${params.length}`);
    };
    if (patch.payerAccountId !== undefined) {
      assign('payer_account_id', patch.payerAccountId);
    }
    if (patch.payerPubkey !== undefined) {
      assign('payer_pubkey', patch.payerPubkey);
    }
    if (patch.giftReplyId !== undefined) {
      assign('gift_reply_id', patch.giftReplyId);
    }
    if (patch.comment !== undefined) {
      assign('comment', patch.comment);
    }
    if (assignments.length === 0) {
      return;
    }
    // A patch that changes nothing writes no row version (and no db_change row).
    await this.#sql.execute(
      `UPDATE nostr_zap_receipt SET ${assignments.join(', ')} WHERE event_id = $1 AND (${changes.join(' OR ')})`,
      params,
    );
  }

  async getZapReceiptGift(receiptEventId: string): Promise<ZapReceiptGiftState | undefined> {
    const rows = await this.#sql.query<{
      event_id: string;
      message_id: string;
      sats: string | number;
      payer_account_id: string | null;
      payer_pubkey: string | null;
      zap_request_id: string | null;
      gift_reply_id: string | null;
      comment: string | null;
    }>(
      `SELECT event_id, message_id, sats, payer_account_id, payer_pubkey, zap_request_id,
              gift_reply_id, comment
       FROM nostr_zap_receipt
       WHERE event_id = $1`,
      [receiptEventId],
    );
    const row = rows[0];
    if (row === undefined) {
      return undefined;
    }
    return {
      receiptEventId: row.event_id,
      messageId: row.message_id,
      sats: Number(row.sats),
      payerAccountId: row.payer_account_id,
      payerPubkey: row.payer_pubkey,
      zapRequestId: row.zap_request_id,
      giftReplyId: row.gift_reply_id,
      comment: row.comment ?? '',
    };
  }

  async listZapReceiptsAwaitingGiftReply(limit: number): Promise<ZapReceiptGiftRow[]> {
    const rows = await this.#sql.query<{
      event_id: string;
      message_id: string;
      sats: string | number;
      payer_account_id: string | null;
      payer_pubkey: string | null;
      zap_request_id: string | null;
      receipt_created_at: Date | string | null;
      comment: string | null;
    }>(
      `SELECT r.event_id, r.message_id, r.sats, r.payer_account_id, r.payer_pubkey,
              r.zap_request_id, r.comment,
              CASE WHEN (i.receipt->>'created_at') ~ '^\\d+$'
                THEN to_timestamp((i.receipt->>'created_at')::double precision)
                ELSE NULL END AS receipt_created_at
       FROM nostr_zap_receipt r
       LEFT JOIN LATERAL (
         SELECT receipt FROM nostr_zap_ingest
         WHERE receipt_id = r.event_id AND outcome = 'indexed'
         ORDER BY created_at DESC, id DESC LIMIT 1
       ) i ON true
       WHERE gift_reply_id IS NULL
         AND (payer_account_id IS NOT NULL OR payer_pubkey IS NOT NULL)
         AND NOT EXISTS (
           SELECT 1
           FROM nostr_zap_payment p
           JOIN message_invoice invoice ON lower(invoice.payment_hash) = p.payment_hash
           WHERE p.receipt_event_id = r.event_id
             AND invoice.result = 'ok'
             AND invoice.heart IS TRUE
         )
       ORDER BY event_id ASC
       LIMIT $1::integer`,
      [limit],
    );
    return rows.map((row) => ({
      receiptEventId: row.event_id,
      messageId: row.message_id,
      sats: Number(row.sats),
      payerAccountId: row.payer_account_id,
      payerPubkey: row.payer_pubkey,
      zapRequestId: row.zap_request_id,
      receiptCreatedAt:
        row.receipt_created_at === null || row.receipt_created_at === undefined
          ? null
          : row.receipt_created_at instanceof Date
            ? row.receipt_created_at
            : new Date(row.receipt_created_at),
      comment: row.comment ?? '',
    }));
  }

  /**
   * Load photo bytes for a message id.
   *
   * @param id - Message id (`$1`).
   * @returns Photo copy, or `null` when missing / null photo / bad type.
   */
  async getPhoto(id: string): Promise<ForumPhoto | null> {
    const rows = await this.#sql.query<MessagePhotoSqlRow>(
      `SELECT photo, photo_content_type, photo_taken_at FROM message WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    if (row === undefined || row.photo === null || row.photo_content_type === null) {
      return null;
    }
    if (!FORUM_PHOTO_TYPES.has(row.photo_content_type)) {
      return null;
    }
    const photo: ForumPhoto = {
      contentType: row.photo_content_type as ForumPhotoContentType,
      bytes: toUint8Array(row.photo),
    };
    if (typeof row.photo_taken_at === 'string') {
      photo.takenAt = row.photo_taken_at;
    }
    return photo;
  }

  /**
   * Load one extra still (indices 1–9) for a message id.
   *
   * @param id - Message id (`$1`).
   * @param index - Extra index (1–9) (`$2`). Values outside that range return `null`.
   * @returns A copy of the extra photo, or `null` when missing / out of range / bad type.
   */
  async getExtraPhoto(id: string, index: number): Promise<ForumPhoto | null> {
    if (index < 1 || index > 9) {
      return null;
    }
    const rows = await this.#sql.query<MessagePhotoSqlRow>(
      `SELECT photo, photo_content_type, photo_taken_at FROM message_extra_photo WHERE message_id = $1 AND idx = $2`,
      [id, index],
    );
    const row = rows[0];
    if (row === undefined || row.photo === null || row.photo_content_type === null) {
      return null;
    }
    if (!FORUM_PHOTO_TYPES.has(row.photo_content_type)) {
      return null;
    }
    const photo: ForumPhoto = {
      contentType: row.photo_content_type as ForumPhotoContentType,
      bytes: toUint8Array(row.photo),
    };
    if (typeof row.photo_taken_at === 'string') {
      photo.takenAt = row.photo_taken_at;
    }
    return photo;
  }

  /**
   * Extra stills for a message id, ordered by index ascending.
   *
   * @param id - Message id (`$1`).
   * @returns Copies of extras (length 0–9). Empty when none. Skips unrecognized types.
   */
  async listExtraPhotos(id: string): Promise<ForumPhoto[]> {
    const rows = await this.#sql.query<MessagePhotoSqlRow & { idx: number | string }>(
      `SELECT idx, photo, photo_content_type, photo_taken_at FROM message_extra_photo WHERE message_id = $1 ORDER BY idx ASC`,
      [id],
    );
    const extras: ForumPhoto[] = [];
    for (const row of rows) {
      if (row.photo === null || row.photo_content_type === null) {
        continue;
      }
      if (!FORUM_PHOTO_TYPES.has(row.photo_content_type)) {
        continue;
      }
      const photo: ForumPhoto = {
        contentType: row.photo_content_type as ForumPhotoContentType,
        bytes: toUint8Array(row.photo),
      };
      if (typeof row.photo_taken_at === 'string') {
        photo.takenAt = row.photo_taken_at;
      }
      extras.push(photo);
    }
    return extras;
  }

  /**
   * Content types of photo 0 and of the extra stills for a message id in one
   * statement that selects no `bytea` column (`photo IS NOT NULL` reads only
   * the null bitmap). Same filters as {@link PostgresMessageStore.getPhoto}
   * and {@link PostgresMessageStore.listExtraPhotos}: a null photo or an
   * unrecognized type is left out. Each extra keeps its `idx`, so a left-out
   * still never shifts the ones after it.
   *
   * @param id - Message id (`$1`).
   * @returns `photo` (`null` when missing) and `extras` with their `idx`,
   *   ordered by index ascending.
   */
  async getPhotoContentTypes(
    id: string,
  ): Promise<{ photo: ForumPhotoContentType | null; extras: IndexedForumPhotoType[] }> {
    const rows = await this.#sql.query<{ idx: number | string; photo_content_type: string }>(
      `SELECT 0 AS idx, photo_content_type FROM message
       WHERE id = $1 AND photo IS NOT NULL AND photo_content_type IS NOT NULL
       UNION ALL
       SELECT idx, photo_content_type FROM message_extra_photo
       WHERE message_id = $1 AND photo IS NOT NULL
       ORDER BY idx ASC`,
      [id],
    );
    let photo: ForumPhotoContentType | null = null;
    const extras: IndexedForumPhotoType[] = [];
    for (const row of rows) {
      if (!FORUM_PHOTO_TYPES.has(row.photo_content_type)) {
        continue;
      }
      const contentType = row.photo_content_type as ForumPhotoContentType;
      const index = Number(row.idx);
      if (index === 0) {
        photo = contentType;
      } else {
        extras.push({ index, contentType });
      }
    }
    return { photo, extras };
  }

  /**
   * Photo 0 and the extra stills of a message id with their bytes in one
   * `UNION ALL` statement ordered by index, so the set comes from one
   * snapshot and a concurrent {@link PostgresMessageStore.replacePhotos}
   * is seen either completely or not at all. Same filters as
   * {@link PostgresMessageStore.getPhoto} and
   * {@link PostgresMessageStore.listExtraPhotos}: a null photo, a missing
   * type or an unrecognized type is left out. Each extra keeps its `idx`, so
   * a left-out still never shifts the ones after it.
   *
   * @param id - Message id (`$1`).
   * @returns `photo` (`null` when missing) and `extras` with their `idx`,
   *   ordered by index ascending.
   */
  async getPhotoSet(
    id: string,
  ): Promise<{ photo: ForumPhoto | null; extras: IndexedForumPhoto[] }> {
    // Both branches filter null bytes and a null type in SQL.
    const rows = await this.#sql.query<{
      idx: number | string;
      photo: NonNullable<MessagePhotoSqlRow['photo']>;
      photo_content_type: string;
      photo_taken_at?: string | null;
    }>(
      `SELECT 0 AS idx, photo, photo_content_type, photo_taken_at FROM message
       WHERE id = $1 AND photo IS NOT NULL AND photo_content_type IS NOT NULL
       UNION ALL
       SELECT idx, photo, photo_content_type, photo_taken_at FROM message_extra_photo
       WHERE message_id = $1 AND photo IS NOT NULL AND photo_content_type IS NOT NULL
       ORDER BY idx ASC`,
      [id],
    );
    let photo: ForumPhoto | null = null;
    const extras: IndexedForumPhoto[] = [];
    for (const row of rows) {
      if (!FORUM_PHOTO_TYPES.has(row.photo_content_type)) {
        continue;
      }
      const still: ForumPhoto = {
        contentType: row.photo_content_type as ForumPhotoContentType,
        bytes: toUint8Array(row.photo),
      };
      if (typeof row.photo_taken_at === 'string') {
        still.takenAt = row.photo_taken_at;
      }
      const index = Number(row.idx);
      if (index === 0) {
        photo = still;
      } else {
        extras.push({ index, photo: still });
      }
    }
    return { photo, extras };
  }
}

/** SQL row shape for `message_invoice`. */
interface MessageInvoiceSqlRow {
  id: string;
  created_at: Date | string;
  message_id: string;
  payer_account_id: string;
  author_account_id: string;
  amount_sats: string | number;
  lightning_address: string | null;
  zap_request: Record<string, unknown> | string | null;
  result: string;
  http_status: number;
  pr: string | null;
  payment_hash: string | null;
  description: string | null;
  description_hash: string | null;
  is_nip57_invoice: boolean | number | string | null;
  lnurl_response?: Record<string, unknown> | string | null;
  conversation_id?: string | null;
  conversation_message_id?: string | null;
  fiat_pinned?: boolean | null;
  fiat_usd?: string | number | null;
  fiat_chf?: string | number | null;
  fiat_eur?: string | number | null;
  fiat_php?: string | number | null;
  heart?: boolean | null;
  fiat_spot_checked?: boolean | null;
}

/** SQL row shape for `nostr_zap_ingest`. */
interface ZapIngestSqlRow {
  id: string;
  created_at: Date | string;
  receipt_id: string;
  note_event_id: string | null;
  message_id: string | null;
  outcome: string;
  reason: string | null;
  amount_sats: string | number | null;
  fiat_usd: string | number | null;
  fiat_chf: string | number | null;
  fiat_eur: string | number | null;
  fiat_php: string | number | null;
  receipt_pubkey: string | null;
  receipt: Record<string, unknown> | string;
}

/** Parse jsonb that may arrive as object or JSON string. */
function parseJsonObject(
  value: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  return { ...value };
}

/** Map a `message_invoice` SQL row. */
function mapInvoiceAttemptRow(row: MessageInvoiceSqlRow): MessageInvoiceAttempt {
  const result = row.result as MessageInvoiceResult;
  return {
    id: row.id,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    messageId: row.message_id,
    payerAccountId: row.payer_account_id,
    authorAccountId: row.author_account_id,
    amountSats: Number(row.amount_sats),
    lightningAddress: row.lightning_address,
    zapRequest: parseJsonObject(row.zap_request),
    result,
    httpStatus: row.http_status,
    pr: row.pr,
    paymentHash: row.payment_hash,
    description: row.description,
    descriptionHash: row.description_hash,
    isNip57Invoice: Boolean(row.is_nip57_invoice),
    lnurlResponse: parseJsonObject(row.lnurl_response),
    conversationId: row.conversation_id ?? null,
    conversationMessageId: row.conversation_message_id ?? null,
    fiatPinned: row.fiat_pinned === true,
    // NULL (rows before the column) and false both read as unchecked.
    ...(row.fiat_spot_checked === true ? { fiatSpotChecked: true } : {}),
    amountUsd: row.fiat_usd === null || row.fiat_usd === undefined ? null : String(row.fiat_usd),
    amountChf: row.fiat_chf === null || row.fiat_chf === undefined ? null : String(row.fiat_chf),
    amountEur: row.fiat_eur === null || row.fiat_eur === undefined ? null : String(row.fiat_eur),
    amountPhp: row.fiat_php === null || row.fiat_php === undefined ? null : String(row.fiat_php),
    heart: row.heart === true,
  };
}

/** Map a `nostr_zap_ingest` SQL row. */
function mapZapIngestRow(row: ZapIngestSqlRow): ZapIngestRow {
  const receipt = parseJsonObject(row.receipt) ?? {};
  return {
    id: row.id,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    receiptId: row.receipt_id,
    noteEventId: row.note_event_id,
    messageId: row.message_id,
    outcome: row.outcome === 'indexed' ? 'indexed' : 'rejected',
    reason: row.reason,
    amountSats: row.amount_sats === null ? null : Number(row.amount_sats),
    amountUsd: row.fiat_usd === null ? null : String(row.fiat_usd),
    amountChf: row.fiat_chf === null ? null : String(row.fiat_chf),
    amountEur: row.fiat_eur === null ? null : String(row.fiat_eur),
    amountPhp: row.fiat_php === null ? null : String(row.fiat_php),
    receiptPubkey: row.receipt_pubkey,
    receipt,
  };
}
