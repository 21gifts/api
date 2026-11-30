import { createHash } from 'node:crypto';
import type { AccountRole } from '@/lib/auth/store';
import type { LnurlServerConfig } from '@/lib/config';
import type { GoalCurrency } from '@/lib/goal-rate';
import type { ForumPlace } from '@/lib/place';
import { receivingAddress, type ReceivingAccount } from '@/lib/receiving-address';
import { isListedShop } from '@/lib/shop-place';
import type { ForumVideoContentType } from '@/lib/video';

/**
 * Forum message domain: validation, photo decode, public JSON, operator
 * debug JSON, and staff hidden-log JSON projection.
 *
 * Text is free-form encouragement (not unique). Over-long or disallowed
 * control-character input is rejected so a bad value cannot be stored and
 * re-served on every list response. Empty trimmed text is allowed when a
 * photo is attached or `hasVideo`. Newlines (`\n`, `\r`) are allowed; other C0 controls
 * and DEL are not. Photos are JPEG/PNG/WebP only, capped at 1 MiB.
 *
 * Top-level notes have `parentId: null`. Replies are extra rows with
 * `parentId` set (NIP-10). Damus-only inbound authors may have
 * `accountId: null`.
 */

/** Maximum stored length after trim (member posts and member replies). */
export const MESSAGE_MAX_LENGTH = 8000;

/** 400 copy for a missing or invalid positive whole-sat body. */
export const POSITIVE_SATS_BODY_ERROR = 'Expected a JSON body with a positive "sats" integer';

/** Hard cap for inbound Damus reply content (may exceed member 8000). */
export const MESSAGE_INBOUND_REPLY_MAX_LENGTH = 8192;

/** Cap for `listLatest` / GET `/messages` (top-level notes only). Default and max `listFeed` page size. */
export const MESSAGE_LIST_LIMIT = 200;

/** Max wait for `GET /messages/:id?sinceSats=` before returning the current body. */
export const WAIT_SATS_TIMEOUT_MS = 25_000;

/** Poll interval while waiting for `sats` to exceed `sinceSats`. */
export const WAIT_SATS_POLL_MS = 250;

/** Server-side forum feed filter for GET `/messages`. */
export type ForumFeedMode = 'all' | 'active' | 'unpaid' | 'popular';

/** Opaque keyset cursor JSON before base64url encoding. */
export type MessageFeedCursorJson =
  { k: 't'; c: string; i: string } | { k: 's'; s: number; c: string; i: string };

/** Worker publish state for a forum row. */
export type NostrPublishState = 'pending' | 'published' | 'failed' | 'skipped';

/** Maximum decoded photo size in bytes (1 MiB). */
export const MESSAGE_PHOTO_MAX_BYTES = 1_048_576;

/** Maximum still photos on one forum note (index 0 plus extras 1–9). */
export const MESSAGE_PHOTO_MAX_COUNT = 10;

/** Maximum `data` string length accepted by `decodeForumPhoto`. */
export const MESSAGE_PHOTO_MAX_BASE64_LENGTH = Math.ceil(MESSAGE_PHOTO_MAX_BYTES / 3) * 4 + 4;

/** Allowed forum photo MIME types (derived from magic bytes). */
export type ForumPhotoContentType = 'image/jpeg' | 'image/png' | 'image/webp';

/** Decoded forum photo ready for storage. */
export interface ForumPhoto {
  /** MIME type from magic bytes. */
  contentType: ForumPhotoContentType;
  /** Raw image bytes (caller-owned copy). */
  bytes: Uint8Array;
  /** Civil capture time as sent by the client. Absent means null. */
  takenAt?: string | null;
}

/**
 * An extra still with the index it is stored under (`message_extra_photo.idx`,
 * 1–9), which is the `n` of `/messages/:id/photo/<n>.<ext>`. A still that is
 * left out (for example an unrecognized type) does not shift the indices of
 * the stills after it.
 */
export interface IndexedForumPhoto {
  /** Stored index (1–9). */
  index: number;
  /** The still. */
  photo: ForumPhoto;
}

/** Content type of an extra still with the index it is stored under (1–9). */
export interface IndexedForumPhotoType {
  /** Stored index (1–9). */
  index: number;
  /** MIME type of the still. */
  contentType: ForumPhotoContentType;
}

/** Till account of a shop note as stored on the message row. */
export interface MessageShopAccount {
  /** Account id (`message.shop_account_id`). */
  id: string;
  /** The account's username, or `null` when it has none. */
  username: string | null;
  /** Display name; may be empty. */
  name: string;
}

/** Persisted forum row (store-internal; includes `accountId`). */
export interface MessageRow {
  /** Opaque unique message id. */
  id: string;
  /**
   * Author account id, or `null` for Damus-only inbound replies (no 21gifts
   * account). Never auto-created from an inbound npub.
   */
  accountId: string | null;
  /** Display name snapshotted at post time (or Damus kind:0 / truncated npub). */
  name: string;
  /** Message body (already normalised; may be empty when `hasPhoto` or `hasVideo`). */
  text: string;
  /** Creation instant. */
  createdAt: Date;
  /** Whether a photo is stored for this message (bytes never on the row). */
  hasPhoto: boolean;
  /**
   * Still-photo count 0–10 when known (`hasPhoto` plus extra stills).
   * Omitted on older fixtures; serializers default `hasPhoto ? 1 : 0`.
   */
  photoCount?: number;
  /** Whether a video file is stored for this message. */
  hasVideo?: boolean;
  /** Stored video MIME, or `null`. */
  videoContentType?: ForumVideoContentType | null;
  /** Parent note id for NIP-10 replies; `null` for top-level notes. */
  parentId: string | null;
  /**
   * Author Nostr pubkey (hex) when known from a signed event; else null.
   * Set for Damus inbound and optionally for published member notes.
   */
  authorPubkey: string | null;
  /** Signed kind:1 id, or `null` until the worker signs. */
  eventId: string | null;
  /** Fan-out state. */
  nostrPublishState: NostrPublishState;
  /**
   * Amount sent with a reply, or collected zap total on a top-level note,
   * in whole sats.
   */
  sats: number;
  /** USD snapshot frozen when sats were credited. */
  amountUsd?: string | null;
  /** CHF snapshot frozen when sats were credited. */
  amountChf?: string | null;
  /** EUR snapshot frozen when sats were credited. */
  amountEur?: string | null;
  /** PHP snapshot frozen when sats were credited. */
  amountPhp?: string | null;
  /**
   * Later zap or settled payout receipts on a reply, in whole sats. Omitted
   * means none yet. Never negative.
   */
  receivedSats?: number;
  /** USD snapshot of later receipts on a reply, or null. */
  receivedAmountUsd?: string | null;
  /** CHF snapshot of later receipts on a reply, or null. */
  receivedAmountChf?: string | null;
  /** EUR snapshot of later receipts on a reply, or null. */
  receivedAmountEur?: string | null;
  /** PHP snapshot of later receipts on a reply, or null. */
  receivedAmountPhp?: string | null;
  /**
   * `@username` marks resolved when the note was sent. Empty or omitted
   * means none. A later username change does not rewrite this list.
   */
  mentions?: readonly { accountId: string; username: string }[];
  /**
   * Optional whole-sat ask on a top-level note. Omit or `null` means no goal.
   */
  goalSats?: number | null;
  /**
   * Frozen ask currency. Omit or `null` means no currency ask (legacy
   * `goalSats` may still be set).
   */
  goalCurrency?: GoalCurrency | null;
  /**
   * Optional repayment obligation on a top-level ask. Stored as SQL NULL or
   * `true` only; never `false`. Omit or `null` means no obligation.
   */
  goalRepayable?: true | null;
  /**
   * Optional agreed repayment term in whole days on a repayable ask.
   * Stored as SQL NULL or 1..3650. Omit or `null` means no term.
   */
  goalTermDays?: number | null;
  /**
   * When a repayable ask first reached its goal: on a fiat ask when the
   * collected amount in the ask currency reached the typed amount (rounded to
   * cents; sats do not count), otherwise when collected sats reached
   * `goalSats`. Null until then, including on donations. Set once, never moved.
   */
  goalFundedAt?: Date | null;
  /**
   * When the author explicitly ended collecting on a repayable ask.
   * Null until then; a close is final.
   */
  goalClosedAt?: Date | null;
  /** True when an early fiat close froze the per-giver debt units. */
  goalDebtFrozen?: boolean;
  /** Canonical typed ask amount (dot decimal). Null when there is no currency ask. */
  goalAmount?: string | null;
  /** Gift-day USD snapshot of the frozen ask, or null. */
  goalAmountUsd?: string | null;
  /** Gift-day CHF snapshot of the frozen ask, or null. */
  goalAmountChf?: string | null;
  /** Gift-day EUR snapshot of the frozen ask, or null. */
  goalAmountEur?: string | null;
  /** Gift-day PHP snapshot of the frozen ask, or null. */
  goalAmountPhp?: string | null;
  /**
   * Optional map pin on a top-level note. Omit or `null` means no place.
   */
  place?: ForumPlace | null;
  /**
   * Optional 21.gifts account linked to a shop note (the till account). Not
   * the author. Omit or `null` means none. `username` is `null` when the
   * account has no username (for example the survivor of an account merge);
   * the account is still assigned and the note can still be a listed shop.
   */
  shopAccount?: MessageShopAccount | null;
  /**
   * npub of the note's shop identity (`shop_identity`), or `null`/omitted
   * when it has none. Public JSON exposes it only while the note is listed.
   */
  shopNpub?: string | null;
  /** Stored signed event JSON, or `null` until signed. */
  nostrEvent: Record<string, unknown> | null;
  /** Lease expiry (epoch ms), or `null`. */
  claimedUntil: number | null;
  /** First sign-or-publish attempt (epoch ms), or `null`. */
  nostrFirstAttemptAt: number | null;
  /** Publish epoch (`space` vs `space+public`). */
  nostrPublishEpoch: string | null;
  /** Sign/publish attempts in the current epoch. */
  nostrAttempts: number;
  /**
   * Soft-delete stamp when staff hid this note (or a parent hide tagged it).
   * `null` while the row is live. Default `null` on create.
   */
  deletedAt: Date | null;
  /**
   * Account id of the staff member who stamped `deletedAt`, or `null` while
   * live. Default `null` on create. Not a foreign key.
   */
  deletedBy: string | null;
  /**
   * Store-internal fingerprint for live media dedupe (`forumContentFingerprint`).
   * Set only when media is stored, `accountId` is not null, and `eventId` is
   * null; otherwise `null` / omitted. Never included in {@link PublicMessage}.
   */
  contentFp?: string | null;
  /**
   * Civil capture times aligned with still index 0..photoCount-1. Missing on
   * old fixtures means no stored times.
   */
  photoTakenAts?: (string | null)[];
  /**
   * Civil capture time read from the video file. Omitted when the file has none.
   * Not included in public JSON.
   */
  videoTakenAt?: string | null;
}

/**
 * Public JSON shape of a forum message (no event id, no photo bytes).
 * Live list, single-note GET, and replies include `accountId` whenever the
 * stored author id is non-null, with or without a session, and omit it for
 * an external row. Mentions stay tied to that same flag.
 */
export interface PublicMessage {
  /** Opaque unique message id. */
  id: string;
  /**
   * 21gifts author id; omitted when the stored author id is null (external /
   * Nostr). Live list, single-note GET, and replies include it when the
   * stored author id is non-null, with or without a session.
   */
  accountId?: string;
  /**
   * `@username` marks resolved at send time. Present only when `accountId`
   * is included and at least one mark hit an account.
   */
  mentions?: { username: string; accountId: string }[];
  /** Author display name at post time. */
  name: string;
  /** Message body (may be empty when `hasPhoto` or `hasVideo` is true). */
  text: string;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /**
   * Amount sent with a reply, or collected zap total on a top-level note
   * (always present).
   */
  sats: number;
  /** Stored USD snapshot, or null when pricing was unavailable. */
  amountUsd: string | null;
  /** Stored CHF snapshot, or null when pricing was unavailable. */
  amountChf: string | null;
  /** Stored EUR snapshot, or null when pricing was unavailable. */
  amountEur: string | null;
  /** Stored PHP snapshot, or null when pricing was unavailable. */
  amountPhp: string | null;
  /**
   * Later payments on a reply. Present on replies (0 when none). Omitted on
   * top-level notes.
   */
  receivedSats?: number;
  /** USD snapshot of later reply receipts, or null. Omitted on notes. */
  receivedAmountUsd?: string | null;
  /** CHF snapshot of later reply receipts, or null. Omitted on notes. */
  receivedAmountChf?: string | null;
  /** EUR snapshot of later reply receipts, or null. Omitted on notes. */
  receivedAmountEur?: string | null;
  /** PHP snapshot of later reply receipts, or null. Omitted on notes. */
  receivedAmountPhp?: string | null;
  /**
   * Optional whole-sat ask on a top-level note. Included only when the stored
   * value is a positive integer; omitted on replies and when unset.
   */
  goalSats?: number;
  /**
   * Frozen ask currency. Included only when `goalCurrency` is stored; omitted
   * on legacy rows (they still expose `goalSats` as today).
   */
  goalCurrency?: GoalCurrency;
  /**
   * Repayment obligation. Included only when the stored column is `true`;
   * omitted when null. Never `false`.
   */
  goalRepayable?: true;
  /**
   * ISO-8601 timestamp when the ask first counted as funded (stored
   * `goal_funded_at`). Included only when that column is set; omitted
   * otherwise. Clients take "funded" from this key instead of recomputing it.
   */
  goalFundedAt?: string;
  /**
   * ISO-8601 timestamp when the author ended collecting. Included only when
   * the stored close timestamp is set; omitted otherwise.
   */
  goalClosedAt?: string;
  /**
   * Agreed repayment term in whole days. Included only when the stored
   * column is not null; omitted when null.
   */
  goalTermDays?: number;
  /** Canonical typed ask amount. Present only with `goalCurrency`. */
  goalAmount?: string;
  /** Frozen USD snapshot. Key present with `goalCurrency` even when null. */
  goalAmountUsd?: string | null;
  /** Frozen CHF snapshot. Key present with `goalCurrency` even when null. */
  goalAmountChf?: string | null;
  /** Frozen EUR snapshot. Key present with `goalCurrency` even when null. */
  goalAmountEur?: string | null;
  /** Frozen PHP snapshot. Key present with `goalCurrency` even when null. */
  goalAmountPhp?: string | null;
  /**
   * Optional map pin. Included only when stored; omitted when unset (same
   * omit rule as `parentId`). `label` is a string or JSON `null`.
   * `address` is the structured postal address or JSON `null`.
   */
  place?: ForumPlace;
  /**
   * Optional 21.gifts account linked to a shop note. Not the author.
   * Included only when stored; omitted when unset (same omit rule as `place`).
   * Present even when `accountId` is omitted.
   */
  shopAccount?: { id: string; username: string; name: string };
  /** npub of the listed shop, or `null` when the note is not a listed shop with a key. */
  shopNpub: string | null;
  /** Whether `POST /messages/:id/invoice` can run. */
  payable: boolean;
  /**
   * Whether the author is a member who can receive ({@link receivingAddress}
   * non-null), whether or not the note is signed yet. False for an external
   * author, a missing account, and a soft-hidden row.
   */
  authorCanReceive: boolean;
  /** True when a photo can be fetched via GET `/messages/:id/photo`. */
  hasPhoto: boolean;
  /**
   * Still-photo count (0–10). `0` when there are no stills; otherwise
   * 1 + extra count. A video poster is photo 0 (`hasPhoto` true, `photoCount` 1).
   */
  photoCount: number;
  /**
   * Civil capture times aligned with stills 0..photoCount-1. Always present;
   * length === photoCount; null slots when unknown; `[]` when no stills.
   */
  photoTakenAts: (string | null)[];
  /**
   * Civil capture time of the only still. Present only when photoCount === 1
   * (null allowed). Omitted otherwise.
   */
  photoTakenAt?: string | null;
  /** True when a video can be fetched via GET `/messages/:id/video.mp4|.webm|.mov`. */
  hasVideo: boolean;
  /** Stored video MIME when `hasVideo` is true; otherwise `null`. */
  videoContentType: ForumVideoContentType | null;
  /**
   * Author's live `account.role` (not a snapshot). Present for 21gifts
   * authors (`"basis"` when the account is missing). Omitted for Damus-only
   * authors.
   */
  role?: AccountRole;
  /** Marks a visible external Nostr-authored row; the pubkey remains private. */
  via?: 'nostr';
  /**
   * Number of direct replies (`parent_id` children). A top-level note
   * includes `replyCount` on `GET /messages` and on `GET /messages/:id`
   * (including 0). Only a reply omits it.
   */
  replyCount?: number;
  /**
   * Parent note id for a reply. Omitted on top-level notes (`parentId` null).
   */
  parentId?: string;
  /**
   * ISO-8601 hide timestamp. Set only when staff serialize a hidden row.
   * Omitted on live JSON.
   */
  deletedAt?: string;
  /**
   * Staff member who hid the note. Set only with {@link PublicMessage.deletedAt}.
   */
  deletedBy?: { id: string | null; name: string | null; role: AccountRole | null };
}

/**
 * SHA-256 hex of utf8(text) + 0x00 + SHA-256(mediaBytes). Media required.
 *
 * Matches the SQL photo backfill (`digest(photo, 'sha256')` with a 0x00
 * separator after the UTF-8 text). When `extraMedia` is omitted or empty the
 * two-arg formula is unchanged. When extras are present, each extra's
 * SHA-256 digest is appended onto the outer hasher in index order (1..n).
 *
 * @param text - Already-normalised forum text (may be empty).
 * @param mediaBytes - Photo or video bytes (video wins when both exist).
 * @param extraMedia - Optional extra still-photo bytes (indices 1..n). Omit
 *   or pass empty for the N=1 fingerprint. Video paths must not pass extras.
 * @returns Lowercase hex SHA-256 (64 characters).
 */
export function forumContentFingerprint(
  text: string,
  mediaBytes: Uint8Array,
  extraMedia?: readonly Uint8Array[],
): string {
  const mediaDigest = createHash('sha256').update(mediaBytes).digest();
  const hasher = createHash('sha256')
    .update(Buffer.from(text, 'utf8'))
    .update(Buffer.from([0x00]))
    .update(mediaDigest);
  for (const extra of extraMedia ?? []) {
    hasher.update(createHash('sha256').update(extra).digest());
  }
  return hasher.digest('hex');
}

/** Public/debug/hidden JSON `photoCount` (0–10). */
function photoCountOf(row: MessageRow): number {
  return typeof row.photoCount === 'number' ? row.photoCount : row.hasPhoto ? 1 : 0;
}

/**
 * Public/debug/hidden JSON capture times. Length === photoCount; missing
 * stored times become that many nulls; no stills → `[]`. `photoTakenAt` is
 * present only when photoCount === 1.
 */
function photoTakenJson(row: MessageRow): {
  photoTakenAts: (string | null)[];
  photoTakenAt?: string | null;
} {
  const count = photoCountOf(row);
  const stored = row.photoTakenAts;
  const photoTakenAts: (string | null)[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = stored === undefined ? undefined : stored[i];
    photoTakenAts.push(typeof slot === 'string' ? slot : null);
  }
  if (count === 1) {
    return { photoTakenAts, photoTakenAt: photoTakenAts[0] ?? null };
  }
  return { photoTakenAts };
}

/**
 * Public/debug/hidden JSON `goalSats` when the stored value is a positive
 * integer on a top-level note. Omitted on replies and when unset/0.
 */
function publicGoalSats(row: MessageRow): number | undefined {
  if (row.parentId !== null) {
    return undefined;
  }
  const value = row.goalSats;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Public/debug/hidden JSON `goalRepayable` when the stored column is true.
 * Omitted when null. Never `false`.
 */
function publicGoalRepayable(row: MessageRow): true | undefined {
  return row.goalRepayable === true ? true : undefined;
}

/**
 * Public/debug/hidden JSON `goalFundedAt` when the stored `goal_funded_at`
 * is set on a top-level note. Omitted when null or unset, and on replies
 * (a reply carries no ask). The stored value never moves, so this is the
 * api's answer to "funded", not a recomputation from the totals.
 */
function publicGoalFundedAt(row: MessageRow): string | undefined {
  if (row.parentId !== null) {
    return undefined;
  }
  return row.goalFundedAt instanceof Date ? row.goalFundedAt.toISOString() : undefined;
}

/**
 * Public/debug/hidden JSON `goalClosedAt` when the stored timestamp is set.
 * Omitted when null or unset.
 */
function publicGoalClosedAt(row: MessageRow): string | undefined {
  return row.goalClosedAt instanceof Date ? row.goalClosedAt.toISOString() : undefined;
}

/**
 * Public/debug/hidden JSON `goalTermDays` when the stored column is not null.
 * Omitted when null.
 */
function publicGoalTermDays(row: MessageRow): number | undefined {
  const value = row.goalTermDays;
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

/**
 * Public/debug/hidden JSON `place` when both coordinates are stored.
 * Omitted when unset or null (same omit rule as `parentId`).
 */
function publicPlace(row: MessageRow): ForumPlace | undefined {
  const place = row.place;
  if (place === undefined || place === null) {
    return undefined;
  }
  return {
    lat: place.lat,
    lng: place.lng,
    label: place.label,
    address: place.address ?? null,
  };
}

/**
 * Public/hidden JSON `shopAccount` when one is stored. Omitted when unset
 * or null (same omit rule as `place`), and when the account has no
 * username. Included even when `includeAccountId` is false. `name` may be
 * empty.
 */
function publicShopAccount(
  row: MessageRow,
): { id: string; username: string; name: string } | undefined {
  const shop = row.shopAccount;
  if (shop === undefined || shop === null || shop.username === null) {
    return undefined;
  }
  return { id: shop.id, username: shop.username, name: shop.name };
}

/**
 * Public/debug/hidden JSON currency-ask keys when `goalCurrency` is stored.
 * Omitted on legacy rows so they stay unchanged.
 */
function publicGoalCurrency(row: MessageRow):
  | {
      goalCurrency: GoalCurrency;
      goalAmount: string;
      goalAmountUsd: string | null;
      goalAmountChf: string | null;
      goalAmountEur: string | null;
      goalAmountPhp: string | null;
    }
  | undefined {
  const currency = row.goalCurrency;
  const amount = row.goalAmount;
  if (currency === undefined || currency === null || typeof amount !== 'string' || amount === '') {
    return undefined;
  }
  return {
    goalCurrency: currency,
    goalAmount: amount,
    goalAmountUsd: row.goalAmountUsd ?? null,
    goalAmountChf: row.goalAmountChf ?? null,
    goalAmountEur: row.goalAmountEur ?? null,
    goalAmountPhp: row.goalAmountPhp ?? null,
  };
}

/**
 * Civil camera capture time as sent by the client. Not converted to UTC.
 *
 * Accepts `YYYY-MM-DDTHH:MM:SS` optionally with a `±HH:MM` offset. Rejects
 * `Z`, fractional seconds, leap seconds, and impossible calendar dates.
 * A missing or invalid value is `null` (the post still succeeds).
 *
 * @param value - Client `takenAt` (any JSON type).
 * @returns The original string when valid; otherwise `null`. Never appends `Z`.
 */
export function normalizePhotoTakenAt(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([+-]\d{2}:\d{2})?$/.exec(value);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offset = match[7];
  const maxYear = new Date().getUTCFullYear() + 1;
  if (year < 1990 || year > maxYear) {
    return null;
  }
  if (month < 1 || month > 12) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  if (offset !== undefined) {
    const offsetHours = Number(offset.slice(1, 3));
    const offsetMinutes = Number(offset.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) {
      return null;
    }
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return value;
}

/**
 * Trim and validate forum message text.
 *
 * Empty / whitespace-only input becomes `''` (valid for photo-only or video-only posts).
 * Over-long text and disallowed controls still reject.
 *
 * @param raw - User input.
 * @param maxLength - Maximum length after trim (default {@link MESSAGE_MAX_LENGTH}).
 * @returns The trimmed text (possibly empty), or `null` when longer than
 * `maxLength`, or contains a C0 control other than LF/CR
 * (`charCode < 32` except 10 and 13) or DEL (`=== 127`). Internal spaces
 * and newlines are kept.
 */
export function normalizeForumText(
  raw: string,
  maxLength: number = MESSAGE_MAX_LENGTH,
): string | null {
  const trimmed = raw.trim();
  if (trimmed.length > maxLength) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code === 10 || code === 13) {
      continue;
    }
    if (code < 32 || code === 127) {
      return null;
    }
  }
  return trimmed;
}

/**
 * Truncate a hex pubkey or npub-like string for Damus-only display names.
 *
 * @param pubkeyHex - 64-char hex pubkey when available.
 * @returns Short display token (never empty).
 */
export function truncatePubkeyDisplay(pubkeyHex: string): string {
  const trimmed = pubkeyHex.trim().toLowerCase();
  if (trimmed.length <= 12) {
    return trimmed === '' ? 'npub' : trimmed;
  }
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

/** Pay flags of one public forum row. */
export interface MessagePay {
  /** Whether `POST /messages/:id/invoice` can run (signed note, author can receive). */
  payable: boolean;
  /** Whether the author can receive, signed or not. */
  authorCanReceive: boolean;
}

/** Pay flags of an external, missing-author, or otherwise unpayable row. */
export const NOT_PAYABLE: MessagePay = { payable: false, authorCanReceive: false };

/**
 * Pay flags of a forum row.
 *
 * `authorCanReceive` is {@link receivingAddress} of the author being non-null
 * (a verified wallet with the LNURL server configured). `payable` adds the
 * mint gate: a non-empty signed `eventId`.
 *
 * @param row - Forum row (`eventId` is the mint gate).
 * @param author - Author account when known.
 * @param lnurlServer - LNURL server config, or `undefined` when off.
 * @returns Both flags; both false without an author.
 */
export function messagePay(
  row: { eventId: string | null },
  author: ReceivingAccount | undefined,
  lnurlServer: LnurlServerConfig | undefined,
): MessagePay {
  const authorCanReceive = author !== undefined && receivingAddress(author, lnurlServer) !== null;
  const signed = row.eventId !== null && row.eventId !== '';
  return { payable: signed && authorCanReceive, authorCanReceive };
}

/**
 * Project a store row to its public JSON shape.
 *
 * When `row.name` is empty after trim, JSON `name` is
 * {@link truncatePubkeyDisplay} of `row.authorPubkey` (`'npub'` when the
 * pubkey is missing). Non-empty names are unchanged. Invalid `createdAt`
 * is not guarded here: `toISOString()` still throws. `GET /messages/:id/replies`
 * and `GET /members/:accountId/replies` omit that child (200, siblings remain);
 * `GET /messages` (list), `GET /members/:accountId/posts`, and public
 * `GET /messages/:id` return 503.
 *
 * @param row - Persisted message.
 * @param pay - Pay flags from {@link messagePay} (or {@link NOT_PAYABLE}).
 * @param role - Author's live {@link AccountRole}, or `undefined` for Damus-only.
 * @param replyCount - Reply count for a top-level `GET /messages` list row
 * and for a top-level `GET /messages/:id`, including 0. A reply passes
 * `undefined` so the key is omitted.
 * @param includeAccountId - When true, set `accountId` for 21gifts authors
 * (`row.accountId !== null`). Live list, single-note GET, and replies pass
 * true with or without a session.
 * @param hidden - When set, stamp `deletedAt` / `deletedBy` and force
 * `payable` and `authorCanReceive` false (the `pay` argument is ignored).
 * Omit on live JSON so those keys are absent.
 *
 * @returns Public fields (`sats`, `payable`, `authorCanReceive`, `hasPhoto`, `photoCount`,
 * `photoTakenAts` (always, length === photoCount, nulls when unknown, `[]`
 * when no stills), optional `photoTakenAt` only when photoCount === 1
 * (equal to slot 0, null allowed; omitted otherwise), `hasVideo`,
 * `videoContentType`; live `role` for 21gifts authors;
 * optional `via: 'nostr'` when `row.accountId === null && row.authorPubkey !== null`;
 * optional `accountId` when requested; optional `parentId` when
 * `row.parentId !== null`; optional `mentions` (`{ username, accountId }[]`) when `includeAccountId` is true and the stored list is non-empty; optional `goalSats` when the stored value is a
 * positive integer on a top-level note; optional `goalRepayable: true` when
 * the stored column is true (omitted when null; never false); optional
 * `goalFundedAt` ISO-8601 when the stored `goal_funded_at` is set; optional
 * `goalClosedAt` ISO-8601 when the stored close timestamp is set; optional
 * `goalTermDays` when the stored column is not null (omitted when null);
 * optional currency-ask keys when `goalCurrency` is stored; optional `place` when stored;
 * optional `shopAccount` when stored and the till account has a username (also when
 * `includeAccountId` is false);
 * optional hide stamps when `hidden`
 * is set); `createdAt` ISO-8601. Never includes photo or video bytes, and
 * never includes `contentFp`. Omits the `parentId` key on top-level notes.
 * Omits `goalSats` on replies and when the stored value is null, 0, or unset.
 * Omits `goalRepayable` when the stored column is null.
 * Omits `goalFundedAt` when the stored `goal_funded_at` is null or unset.
 * Omits `goalClosedAt` when the stored timestamp is null or unset.
 * Omits `goalTermDays` when the stored column is null.
 * Omits `goalCurrency` / `goalAmount` / `goalAmountUsd` / `goalAmountChf` /
 * `goalAmountEur` / `goalAmountPhp` when `goalCurrency` is null.
 * Omits `place` when unset or null.
 * Omits `shopAccount` when unset or null, or when the till account has no username.
 * On a reply, always includes `receivedSats` (`row.receivedSats ?? 0`) and
 * the four `receivedAmount*` keys (stored string or null). Omits those five
 * keys on a top-level note.
 * Live serialize omits `deletedAt` / `deletedBy`.
 * @throws RangeError (or Error) when createdAt is invalid.
 */
export function serializeMessage(
  row: MessageRow,
  pay: MessagePay,
  role: AccountRole | undefined,
  replyCount?: number,
  includeAccountId?: boolean,
  hidden?: {
    deletedAt: Date;
    deletedBy: { id: string | null; name: string | null; role: AccountRole | null };
  },
): PublicMessage {
  const taken = photoTakenJson(row);
  const body: PublicMessage = {
    id: row.id,
    name: row.name.trim() === '' ? truncatePubkeyDisplay(row.authorPubkey ?? '') : row.name,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
    sats: row.sats,
    amountUsd: row.amountUsd ?? null,
    amountChf: row.amountChf ?? null,
    amountEur: row.amountEur ?? null,
    amountPhp: row.amountPhp ?? null,
    payable: hidden === undefined ? pay.payable : false,
    authorCanReceive: hidden === undefined ? pay.authorCanReceive : false,
    hasPhoto: row.hasPhoto,
    photoCount: photoCountOf(row),
    photoTakenAts: taken.photoTakenAts,
    hasVideo: row.hasVideo === true,
    videoContentType: row.videoContentType ?? null,
    shopNpub: isListedShop(row) ? (row.shopNpub ?? null) : null,
  };
  if (taken.photoTakenAt !== undefined) {
    body.photoTakenAt = taken.photoTakenAt;
  }
  if (role !== undefined) {
    body.role = role;
  }
  if (row.accountId === null && row.authorPubkey !== null) {
    body.via = 'nostr';
  }
  if (replyCount !== undefined) {
    body.replyCount = replyCount;
  }
  if (includeAccountId === true && row.accountId !== null) {
    body.accountId = row.accountId;
  }
  if (includeAccountId === true && row.mentions !== undefined && row.mentions.length > 0) {
    body.mentions = row.mentions.map((mark) => ({
      username: mark.username,
      accountId: mark.accountId,
    }));
  }
  if (row.parentId !== null) {
    body.parentId = row.parentId;
    body.receivedSats = row.receivedSats ?? 0;
    body.receivedAmountUsd = row.receivedAmountUsd ?? null;
    body.receivedAmountChf = row.receivedAmountChf ?? null;
    body.receivedAmountEur = row.receivedAmountEur ?? null;
    body.receivedAmountPhp = row.receivedAmountPhp ?? null;
  }
  const goalSats = publicGoalSats(row);
  if (goalSats !== undefined) {
    body.goalSats = goalSats;
  }
  const goalRepayable = publicGoalRepayable(row);
  if (goalRepayable !== undefined) {
    body.goalRepayable = goalRepayable;
  }
  const goalFundedAt = publicGoalFundedAt(row);
  if (goalFundedAt !== undefined) {
    body.goalFundedAt = goalFundedAt;
  }
  const goalClosedAt = publicGoalClosedAt(row);
  if (goalClosedAt !== undefined) {
    body.goalClosedAt = goalClosedAt;
  }
  const goalTermDays = publicGoalTermDays(row);
  if (goalTermDays !== undefined) {
    body.goalTermDays = goalTermDays;
  }
  const goalCurrency = publicGoalCurrency(row);
  if (goalCurrency !== undefined) {
    body.goalCurrency = goalCurrency.goalCurrency;
    body.goalAmount = goalCurrency.goalAmount;
    body.goalAmountUsd = goalCurrency.goalAmountUsd;
    body.goalAmountChf = goalCurrency.goalAmountChf;
    body.goalAmountEur = goalCurrency.goalAmountEur;
    body.goalAmountPhp = goalCurrency.goalAmountPhp;
  }
  const place = publicPlace(row);
  if (place !== undefined) {
    body.place = place;
  }
  const shopAccount = publicShopAccount(row);
  if (shopAccount !== undefined) {
    body.shopAccount = shopAccount;
  }
  if (hidden !== undefined) {
    body.deletedAt = hidden.deletedAt.toISOString();
    body.deletedBy = hidden.deletedBy;
  }
  return body;
}

/** Optional still-photo lengths for operator debug JSON (never payloads). */
export interface DebugMessagePhotoMeta {
  /** Photo 0 MIME, or `null` when none. */
  photoContentType: string | null;
  /** Photo 0 byte length, or `0`. */
  photoBytes: number;
  /** Extra stills (indices 1–9) with lengths and civil capture time. */
  extraPhotos: Array<{
    idx: number;
    photoContentType: string | null;
    bytes: number;
    photoTakenAt: string | null;
  }>;
}

/**
 * Project a store row to operator debug JSON (includes soft-hide stamps).
 *
 * Always includes `accountId` (JSON `null` for Damus-only rows). Soft-hidden
 * rows keep `text` and `deletedAt` / `deletedBy`. Includes every
 * {@link MessageRow} column (`nostrEvent`, `claimedUntil`,
 * `nostrFirstAttemptAt`, `nostrPublishEpoch`, `contentFp`). Photo/video
 * **payloads** stay off JSON; `photo` / extra stills are MIME + byte length.
 *
 * @param row - Persisted message (including hidden rows and replies).
 * @param photo - Optional photo 0 / extra-still lengths (defaults: `null` / `0` / `[]`).
 * @returns Debug fields including `photoTakenAts` (always, length ===
 *   photoCount, nulls when unknown, `[]` when no stills) and `photoTakenAt`
 *   only when photoCount === 1 (equal to slot 0, null allowed; omitted
 *   otherwise); `createdAt` / `deletedAt` ISO-8601 (`deletedAt` null when
 *   live). `goalSats` is the stored column (JSON `null` when unset).
 *   `goalRepayable` is included only when the stored column is true (omitted
 *   when null; never false). `goalFundedAt` is the stored `goal_funded_at`
 *   as ISO-8601 and is omitted when null. `goalClosedAt` is the stored timestamp as
 *   ISO-8601 and is omitted when null. `goalTermDays` is included only when
 *   the stored column is not null (omitted when null). Currency-ask keys are
 *   included only when `goalCurrency` is stored. Always includes `placeLat` / `placeLng` /
 *   `placeLabel` / `placeStreet` / `placeHouseNumber` / `placePostalCode` /
 *   `placeCity` / `placeCountry` (JSON `null` when unset). Always includes
 *   `shopAccountId` (`null` when unset). Does not include the shop username
 *   or name.
 * @throws RangeError (or Error) when `createdAt` or `deletedAt` is invalid.
 */
export function serializeDebugMessage(
  row: MessageRow,
  photo?: DebugMessagePhotoMeta,
): Record<string, unknown> {
  const deletedAt = row.deletedAt ?? null;
  const taken = photoTakenJson(row);
  const goalCurrency = publicGoalCurrency(row);
  const goalFundedAt = publicGoalFundedAt(row);
  const goalClosedAt = publicGoalClosedAt(row);
  return {
    id: row.id,
    name: row.name,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
    sats: row.sats,
    amountUsd: row.amountUsd ?? null,
    amountChf: row.amountChf ?? null,
    amountEur: row.amountEur ?? null,
    amountPhp: row.amountPhp ?? null,
    hasPhoto: row.hasPhoto === true,
    photoCount: photoCountOf(row),
    photoTakenAts: taken.photoTakenAts,
    ...(taken.photoTakenAt === undefined ? {} : { photoTakenAt: taken.photoTakenAt }),
    hasVideo: row.hasVideo === true,
    videoContentType: row.videoContentType ?? null,
    parentId: row.parentId ?? null,
    eventId: row.eventId ?? null,
    nostrPublishState: row.nostrPublishState,
    nostrEvent: row.nostrEvent ?? null,
    claimedUntil: row.claimedUntil ?? null,
    nostrFirstAttemptAt: row.nostrFirstAttemptAt ?? null,
    nostrPublishEpoch: row.nostrPublishEpoch ?? null,
    contentFp: row.contentFp ?? null,
    deletedAt: deletedAt === null ? null : deletedAt.toISOString(),
    deletedBy: row.deletedBy ?? null,
    authorPubkey: row.authorPubkey ?? null,
    nostrAttempts: row.nostrAttempts,
    accountId: row.accountId ?? null,
    goalSats: row.goalSats ?? null,
    ...(row.goalRepayable === true ? { goalRepayable: true } : {}),
    ...(goalFundedAt === undefined ? {} : { goalFundedAt }),
    ...(goalClosedAt === undefined ? {} : { goalClosedAt }),
    ...(typeof row.goalTermDays === 'number' && Number.isInteger(row.goalTermDays)
      ? { goalTermDays: row.goalTermDays }
      : {}),
    ...(goalCurrency === undefined
      ? {}
      : {
          goalCurrency: goalCurrency.goalCurrency,
          goalAmount: goalCurrency.goalAmount,
          goalAmountUsd: goalCurrency.goalAmountUsd,
          goalAmountChf: goalCurrency.goalAmountChf,
          goalAmountEur: goalCurrency.goalAmountEur,
          goalAmountPhp: goalCurrency.goalAmountPhp,
        }),
    placeLat: row.place === undefined || row.place === null ? null : row.place.lat,
    placeLng: row.place === undefined || row.place === null ? null : row.place.lng,
    placeLabel: row.place === undefined || row.place === null ? null : row.place.label,
    placeStreet: row.place?.address?.street ?? null,
    placeHouseNumber: row.place?.address?.houseNumber ?? null,
    placePostalCode: row.place?.address?.postalCode ?? null,
    placeCity: row.place?.address?.city ?? null,
    placeCountry: row.place?.address?.country ?? null,
    shopAccountId:
      row.shopAccount === undefined || row.shopAccount === null ? null : row.shopAccount.id,
    photoContentType: photo?.photoContentType ?? null,
    photoBytes: photo?.photoBytes ?? 0,
    extraPhotos: photo?.extraPhotos ?? [],
  };
}

/**
 * Project a store row to staff hidden-log JSON (who hid it and when).
 *
 * JSON `name` is the stored `row.name` (no empty-name pubkey fallback).
 * Always includes `parentId` (JSON `null` on top-level notes) and
 * `deletedAt` (JSON `null` when live). Optional `via: 'nostr'` is present
 * exactly when `row.accountId === null && row.authorPubkey !== null`; the
 * pubkey itself never appears in this JSON. Includes `accountId` for a
 * 21.gifts author and omits it for an external row. Never includes
 * `eventId`, `nostrPublishState`, `payable`, `authorCanReceive`, author `role`, `nostrEvent`,
 * `claimedUntil`, `contentFp`, nsec, or photo/video bytes.
 *
 * @param row - Persisted message (including hidden rows and replies).
 * @param deletedBy - Resolved deleter `{ id, name, role }` from the route.
 * @returns Hidden-log fields (`id`, `name`, `text`, `createdAt`, `sats`,
 *   optional `accountId` when the author is a 21.gifts account, media flags, `photoTakenAts` (always, length === photoCount, nulls when
 *   unknown, `[]` when no stills), optional `photoTakenAt` only when
 *   photoCount === 1 (equal to slot 0, null allowed; omitted otherwise),
 *   `parentId`, `deletedAt`, `deletedBy`, optional `via`, optional
 *   `goalSats`, optional `goalRepayable: true` when the stored column is true
 *   (omitted when null; never false), optional `goalFundedAt` ISO-8601 when
 *   the stored `goal_funded_at` is set, optional `goalClosedAt` ISO-8601 when
 *   the stored close timestamp is set, optional `goalTermDays` when the stored
 *   column is not null (omitted when null), optional currency-ask keys, and optional
 *   `place`); `createdAt` / `deletedAt` are
 *   ISO-8601 (`deletedAt` null when live). Optional `goalSats` when the
 *   stored value is a positive integer on a top-level note (omitted
 *   otherwise). Optional currency-ask keys when `goalCurrency` is stored
 *   (omitted on legacy rows). Optional `place` when stored (omitted when unset).
 *   Optional `shopAccount` when stored (omitted when unset or when the till
 *   account has no username).
 * @throws RangeError (or Error) when `createdAt` or `deletedAt` is invalid.
 */
export function serializeHiddenMessage(
  row: MessageRow,
  deletedBy: { id: string | null; name: string | null; role: AccountRole | null },
): Record<string, unknown> & { via?: 'nostr' } {
  const deletedAt = row.deletedAt ?? null;
  const goalSats = publicGoalSats(row);
  const goalRepayable = publicGoalRepayable(row);
  const goalFundedAt = publicGoalFundedAt(row);
  const goalClosedAt = publicGoalClosedAt(row);
  const goalTermDays = publicGoalTermDays(row);
  const goalCurrency = publicGoalCurrency(row);
  const taken = photoTakenJson(row);
  const place = publicPlace(row);
  const shopAccount = publicShopAccount(row);
  const body: Record<string, unknown> & { via?: 'nostr' } = {
    id: row.id,
    name: row.name,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
    sats: row.sats,
    amountUsd: row.amountUsd ?? null,
    amountChf: row.amountChf ?? null,
    amountEur: row.amountEur ?? null,
    amountPhp: row.amountPhp ?? null,
    hasPhoto: row.hasPhoto === true,
    photoCount: photoCountOf(row),
    photoTakenAts: taken.photoTakenAts,
    ...(taken.photoTakenAt === undefined ? {} : { photoTakenAt: taken.photoTakenAt }),
    hasVideo: row.hasVideo === true,
    videoContentType: row.videoContentType ?? null,
    parentId: row.parentId ?? null,
    deletedAt: deletedAt === null ? null : deletedAt.toISOString(),
    deletedBy,
    ...(goalSats === undefined ? {} : { goalSats }),
    ...(goalRepayable === undefined ? {} : { goalRepayable }),
    ...(goalFundedAt === undefined ? {} : { goalFundedAt }),
    ...(goalClosedAt === undefined ? {} : { goalClosedAt }),
    ...(goalTermDays === undefined ? {} : { goalTermDays }),
    ...(goalCurrency === undefined
      ? {}
      : {
          goalCurrency: goalCurrency.goalCurrency,
          goalAmount: goalCurrency.goalAmount,
          goalAmountUsd: goalCurrency.goalAmountUsd,
          goalAmountChf: goalCurrency.goalAmountChf,
          goalAmountEur: goalCurrency.goalAmountEur,
          goalAmountPhp: goalCurrency.goalAmountPhp,
        }),
    ...(place === undefined ? {} : { place }),
    ...(shopAccount === undefined ? {} : { shopAccount }),
  };
  if (row.accountId === null && row.authorPubkey !== null) {
    body.via = 'nostr';
  }
  if (row.accountId !== null) {
    body['accountId'] = row.accountId;
  }
  return body;
}

/**
 * Default Nostr columns for a freshly posted row (unsigned, pending).
 *
 * @returns The unsigned/pending defaults. goalSats, goalRepayable, goalTermDays, and the currency-ask columns are null.
 */
export function unsignedNostrDefaults(): Pick<
  MessageRow,
  | 'eventId'
  | 'nostrPublishState'
  | 'sats'
  | 'amountUsd'
  | 'amountChf'
  | 'amountEur'
  | 'amountPhp'
  | 'receivedSats'
  | 'receivedAmountUsd'
  | 'receivedAmountChf'
  | 'receivedAmountEur'
  | 'receivedAmountPhp'
  | 'goalSats'
  | 'goalRepayable'
  | 'goalTermDays'
  | 'goalCurrency'
  | 'goalAmount'
  | 'goalAmountUsd'
  | 'goalAmountChf'
  | 'goalAmountEur'
  | 'goalAmountPhp'
  | 'nostrEvent'
  | 'claimedUntil'
  | 'nostrFirstAttemptAt'
  | 'nostrPublishEpoch'
  | 'nostrAttempts'
  | 'parentId'
  | 'authorPubkey'
  | 'deletedAt'
  | 'deletedBy'
> {
  return {
    eventId: null,
    nostrPublishState: 'pending',
    sats: 0,
    amountUsd: null,
    amountChf: null,
    amountEur: null,
    amountPhp: null,
    receivedSats: 0,
    receivedAmountUsd: null,
    receivedAmountChf: null,
    receivedAmountEur: null,
    receivedAmountPhp: null,
    goalSats: null,
    goalRepayable: null,
    goalTermDays: null,
    goalCurrency: null,
    goalAmount: null,
    goalAmountUsd: null,
    goalAmountChf: null,
    goalAmountEur: null,
    goalAmountPhp: null,
    nostrEvent: null,
    claimedUntil: null,
    nostrFirstAttemptAt: null,
    nostrPublishEpoch: null,
    nostrAttempts: 0,
    parentId: null,
    authorPubkey: null,
    deletedAt: null,
    deletedBy: null,
  };
}

/**
 * Detect JPEG / PNG / WebP from magic bytes.
 *
 * @param bytes - Raw image candidate.
 * @returns The matching {@link ForumPhotoContentType}, or `null` when the
 * prefix is empty, SVG, GIF, HEIC, or otherwise unrecognized.
 */
export function detectImageContentType(bytes: Uint8Array): ForumPhotoContentType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Decode a base64 forum photo and validate size + magic bytes.
 *
 * The declared `contentType` is ignored for the stored type; the MIME comes
 * from {@link detectImageContentType} on the decoded bytes.
 *
 * @param _contentType - Client-declared type (non-authoritative; ignored).
 * @param data - Standard base64 payload.
 * @returns A {@link ForumPhoto} with copied bytes, or `null` on invalid
 * base64, empty decode, oversize encoded
 * (`> {@link MESSAGE_PHOTO_MAX_BASE64_LENGTH}`) or decoded
 * (`> {@link MESSAGE_PHOTO_MAX_BYTES}`), or unrecognized magic.
 */
export function decodeForumPhoto(_contentType: string, data: string): ForumPhoto | null {
  if (data.length === 0) {
    return null;
  }
  // Standard base64 only: alphabet, quartet length, and padding in the last group.
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    return null;
  }
  if (data.length > MESSAGE_PHOTO_MAX_BASE64_LENGTH) {
    return null;
  }
  const decoded = Buffer.from(data, 'base64');
  if (decoded.length === 0 || decoded.length > MESSAGE_PHOTO_MAX_BYTES) {
    return null;
  }
  const bytes = new Uint8Array(decoded.byteLength);
  bytes.set(decoded);
  const detected = detectImageContentType(bytes);
  if (detected === null) {
    return null;
  }
  return { contentType: detected, bytes: bytes.slice() };
}

/**
 * HTTP response for stored forum photo bytes (owner, view, and public note).
 *
 * Same headers as public `GET /messages/:id/photo`: JPEG/PNG/WebP
 * `Content-Type`, one-day public cache, CORS `*`, and an inline
 * `photo.jpg|png|webp` filename from the stored MIME.
 *
 * @param photo - Decoded photo to send (caller-owned bytes).
 * @returns A 200 `Response` whose body is `photo.bytes`.
 */
export function forumPhotoResponse(photo: ForumPhoto): Response {
  const ext =
    photo.contentType === 'image/png' ? 'png' : photo.contentType === 'image/webp' ? 'webp' : 'jpg';
  return new Response(photo.bytes, {
    status: 200,
    headers: {
      'Content-Type': photo.contentType,
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'Content-Disposition': `inline; filename="photo.${ext}"`,
    },
  });
}

/**
 * Opaque base64url JSON cursor for GET `/messages` keyset pagination.
 *
 * @param cursor - Time (`k: 't'`) or popular (`k: 's'`) cursor fields.
 * @returns UTF-8 JSON encoded as standard base64url (padding omitted).
 */
export function encodeMessageFeedCursor(cursor: MessageFeedCursorJson): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/**
 * Decode an opaque feed cursor. Returns null when the payload is not valid
 * base64url JSON of the expected shape (including invalid ISO `c` / non-finite `s`).
 * Does not interpret mode; the GET `/` handler rejects the wrong `k` for the mode.
 *
 * @param raw - Query `cursor` string.
 * @returns The decoded cursor, or `null` when the payload is not valid.
 */
export function decodeMessageFeedCursor(raw: string): MessageFeedCursorJson | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const createdAt = rec['c'];
    const id = rec['i'];
    if (typeof createdAt !== 'string' || typeof id !== 'string') {
      return null;
    }
    if (Number.isNaN(Date.parse(createdAt))) {
      return null;
    }
    if (rec['k'] === 't') {
      return { k: 't', c: createdAt, i: id };
    }
    if (rec['k'] === 's') {
      const sats = rec['s'];
      if (typeof sats !== 'number' || !Number.isFinite(sats)) {
        return null;
      }
      return { k: 's', s: sats, c: createdAt, i: id };
    }
    return null;
  } catch {
    return null;
  }
}
