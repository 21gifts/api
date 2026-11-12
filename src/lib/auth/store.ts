import {
  redactPasskeyRenewField,
  sanitizePasskeyRenewDebug,
} from '@/lib/auth/passkey-renew-report';
import { roleAtLeast } from '@/lib/auth/roles';
import { CHALLENGE_TTL_MS, HEART_SATS_MAX, SESSION_TTL_MS } from '@/lib/config';
import { mentionAccountMatches } from '@/lib/mention-query';
import type { InMemoryPushStore } from '@/lib/push-store';
import { encodeSparkAddress } from '@/lib/spark-address';

/**
 * Persistence for accounts, sessions, and passkeys.
 *
 * {@link InMemoryAuthStore} is the default when `DATABASE_URL` is unset
 * (tests and local boots). {@link PostgresAuthStore} is the durable adapter
 * used when a database URL is configured. Both implement {@link AuthStore}.
 */

/**
 * Account permission / forum display tier. Staff `POST /trust/verify`,
 * `POST /trust/confirm-moderator`, and `POST /trust/appoint-moderator`
 * write `role` plus a trust edge; `POST /trust/propose-moderator` writes
 * the propose edge only. `PATCH /debug/accounts/:id` may still set `role`
 * and does not write edges. New passkey accounts stay `basis`.
 * `verified` is a moderator confirming this person in real
 * life (forum badge), not a verified wallet. `software_developer` is a
 * staff feature role in the Moderators group. `director` (film director) is
 * a member of the Moderators group with only `verified` rights otherwise;
 * only `PATCH /debug/accounts/:id` sets it.
 */
export type AccountRole =
  | 'basis'
  | 'verified'
  | 'director'
  | 'moderator'
  | 'software_developer'
  | 'fond'
  | 'initiator'
  | 'founder';

/**
 * Owner fan-out filter. Omitted / unknown → `all`.
 *
 * - `all` — every living-room post, reply, and zap (default).
 * - `active` — everything `mentions` keeps, plus events whose related top-level post
 *   has `sats > 0` (zaps also when `amountSats > 0`).
 * - `mentions` — a reply or a zap on the recipient's own note, or an `@username`
 *   mark for that recipient. A staff or platform actor is not enough.
 * - `none` — none of that living-room stream, including the dedicated `@username` channel.
 */
export type NotificationLevel = 'all' | 'active' | 'mentions' | 'none';

/**
 * Owner amount-entry unit. Omitted / unknown → `btc`.
 *
 * - `btc` — enter amounts in bitcoin (default).
 * - `fiat` — enter amounts in the member's fiat display currency.
 */
export type AmountUnit = 'btc' | 'fiat';

/**
 * Owner UI language stored on the account. Null on the row means not defined.
 */
export type AccountLocale = 'en' | 'de' | 'es' | 'fil';

/**
 * Owner fiat display currency stored on the account. Null on the row means
 * not defined.
 */
export type AccountFiat = 'CHF' | 'EUR' | 'USD' | 'PHP';

/**
 * Parse a stored or request value into an {@link AmountUnit}.
 *
 * @param raw - Unknown input (DB text, JSON, omitted).
 * @returns `btc` or `fiat`; anything else → `btc`.
 */
export function parseAmountUnit(raw: unknown): AmountUnit {
  if (raw === 'btc' || raw === 'fiat') {
    return raw;
  }
  return 'btc';
}

/**
 * Parse a stored or requested heart amount into a positive Postgres integer.
 *
 * @param raw - Unknown input (DB number, JSON, omitted).
 * @returns A whole number from 1 to {@link HEART_SATS_MAX}; anything else → 1.
 */
export function parseHeartSats(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= HEART_SATS_MAX) {
    return raw;
  }
  return 1;
}

/**
 * Parse a stored locale into an {@link AccountLocale} or null.
 *
 * @param raw - Unknown input (DB text, JSON, omitted).
 * @returns Exact `en`, `de`, `es`, or `fil`; anything else → `null`.
 */
export function parseStoredLocale(raw: unknown): AccountLocale | null {
  if (raw === 'en' || raw === 'de' || raw === 'es' || raw === 'fil') {
    return raw;
  }
  return null;
}

/**
 * Parse a stored fiat currency into an {@link AccountFiat} or null.
 *
 * @param raw - Unknown input (DB text, JSON, omitted).
 * @returns Exact `CHF`, `EUR`, `USD`, or `PHP`; anything else → `null`.
 */
export function parseStoredFiat(raw: unknown): AccountFiat | null {
  if (raw === 'CHF' || raw === 'EUR' || raw === 'USD' || raw === 'PHP') {
    return raw;
  }
  return null;
}

/**
 * A registered account.
 *
 * Identity is {@link Account.id}. `linkingKey` is `null` for passkey accounts
 * and may still be set on rows created before LNURL-auth was removed.
 */
export interface Account {
  /** Opaque unique account id. */
  id: string;
  /**
   * Legacy LNURL-auth linking key (hex), or `null` for passkey accounts.
   */
  linkingKey: string | null;
  /** Permission / forum display tier. */
  role: AccountRole;
  /** Display name, or `null` until the user sets one. */
  name: string | null;
  /**
   * LUD-16 / NIP-05 local-part, or null until set. Optional on the type so
   * fixtures stay valid.
   */
  username?: string | null;
  /**
   * Free-text location set by the owner, or `null` when unset.
   * Not unique. Not a setup step. Public on member and view cards.
   */
  location: string | null;
  /** True after the user dismissed the welcome-forum living-room laws hint. */
  forumLawsDismissed: boolean;
  /**
   * True after the owner saw the in-app wallet intro. Omitted → false.
   * Once true it stays true: `updateAccount` never clears it.
   */
  walletIntroSeen?: boolean;
  /**
   * True when the account has a stored legacy external payout address
   * (`account.lightning_address`). Read-only: `createAccount` and
   * `updateAccount` never write it. Omitted → false.
   */
  hadExternalWallet?: boolean;
  /**
   * Durable capability secret for the public profile URL (`GET /view/:viewKey`).
   * 64 lowercase hex characters. Never a session; never accepted as Bearer.
   */
  viewKey: string;
  /** Creation time (epoch ms). */
  createdAt: number;
  /** Epoch ms when the account first agreed to the living-room rules, or null. */
  rulesAgreedAt: number | null;
  /**
   * True when this is the official 21.gifts platform account. At most one
   * stored account may be true. Default false. Omitted on member `GET /me`.
   */
  isPlatform?: boolean;
  /**
   * True when passkey finish and debug session mint must refuse a bearer
   * (duplicate of another member). Default false. Omitted on member `GET /me`.
   * Operators set this with `PATCH /debug/accounts/:id`.
   */
  sessionRefused?: boolean;
  /** Epoch ms when the owner skipped the name wizard step, or null/omitted. */
  nameSkippedAt?: number | null;
  /** Epoch ms when the owner skipped the receiving-wallet wizard step, or null/omitted. */
  lightningAddressSkippedAt?: number | null;
  /** Id of the single top-level profile forum message, or null/omitted. */
  profileMessageId?: string | null;
  /**
   * Owner fan-out filter. Omitted / unknown → `all`. Not public on member
   * cards or view profiles. Operator debug JSON includes the stored value.
   */
  notificationLevel?: NotificationLevel;
  /**
   * Owner preference for heart-tip notifications. Omitted / unknown → true.
   * Not public on member cards or view profiles.
   */
  notifyHearts?: boolean;
  /**
   * Whole-sat amount one heart payment sends. Omitted on create → 1; omitted
   * on update keeps the stored amount. Invalid → 1. Not public on member
   * cards or view profiles.
   */
  heartSats?: number;
  /**
   * Owner amount-entry unit. Omitted / unknown → `btc`. Not public on member
   * cards or view profiles.
   */
  amountUnit?: AmountUnit;
  /**
   * Owner UI language. Null / omitted means not defined yet. Not public on
   * member cards or view profiles.
   */
  locale?: AccountLocale | null;
  /**
   * Owner fiat display currency. Null / omitted means not defined yet. Not
   * public on member cards or view profiles.
   */
  fiat?: AccountFiat | null;
  /**
   * True when a seed-bearing passkey exists. Does not set `setup` to
   * `wallet`. Omit / false = no seed yet. New passkey register and
   * first-passkey claim set true; seed finish sets true; a social recovery
   * commit (`commitRecovery`) sets true; replace does not.
   */
  walletRequired?: boolean;
  /**
   * Epoch ms recorded after an existing member activates a passkey that
   * can show a recovery phrase, so the app can offer Show recovery
   * phrase next time instead of Activate. Not a confirmation. Null when
   * that has not been recorded.
   */
  walletBackupSeenAt?: number | null;
  /** Identity public key of the member's wallet (66 lower-case hex), or null/omitted. */
  sparkPubkey?: string | null;
  /**
   * Epoch ms of the account's first wallet verification (the LNURL server
   * accepted a registration signed by its wallet key), or null/omitted. A
   * social recovery commit (`commitRecovery`) keeps it when it replaces
   * `sparkPubkey`.
   */
  sparkPubkeyVerifiedAt?: number | null;
}

/** A discoverable WebAuthn credential bound to an account. */
export interface PasskeyCredential {
  /** Credential id as base64url (WebAuthn `id`). */
  credentialId: string;
  /** COSE public key bytes used to verify later assertions. */
  publicKey: Uint8Array;
  /** Authenticator signature counter (clone detection). */
  signCount: number;
  /** Account this credential authenticates. */
  accountId: string;
  /** Creation time (epoch ms). */
  createdAt: number;
}

/** Kind of outstanding WebAuthn ceremony. */
export type PasskeyChallengeType = 'register' | 'authenticate' | 'replace' | 'seed' | 'recovery';

/**
 * A one-time WebAuthn challenge. Registration stores the pending account id;
 * authentication looks the account up from the asserted credential; replace
 * and seed store the signed-in account id (never null). `recovery`: a social
 * recovery ceremony for the account with `accountId`. Consumed only when its
 * pending recovery is stored.
 */
export interface PasskeyChallenge {
  /** Opaque id returned to the client as `challengeId`. */
  id: string;
  /** Which ceremony this challenge belongs to. */
  type: PasskeyChallengeType;
  /** WebAuthn challenge (base64url) from the ceremony generator. */
  challenge: string;
  /**
   * Pending account id for register; signed-in id for replace/seed; the
   * recovered account's id for recovery; `null` for authenticate.
   */
  accountId: string | null;
  /** Whether finish has already consumed this challenge. */
  consumed: boolean;
  /** Issue time (epoch ms). */
  createdAt: number;
  /**
   * Normalised handle from register begin, or omitted/`null` when nameless.
   * Claim, authenticate, seed, and replace omit this field.
   */
  requestedName?: string | null;
}

/**
 * Pending social recovery: stored by the finish, committed or dropped later.
 * An unforwarded one counts as absent once `CHALLENGE_TTL_MS` has passed since
 * `createdAt`; a forwarded one never expires.
 */
export interface PendingRecovery {
  /** Account being recovered. */
  accountId: string;
  /** The account's verified `spark_pubkey` when the recovery was stored. */
  oldSparkPubkey: string;
  /** Identity key of the new wallet (66 lower-case hex). */
  newSparkPubkey: string;
  /** Credential id of the new passkey (base64url, from `verifyRegistration`). */
  credentialId: string;
  /** COSE public key of the new passkey. */
  publicKey: Uint8Array;
  /** Authenticator signature counter of the new passkey. */
  signCount: number;
  /** Time the finish stored it (epoch ms). */
  createdAt: number;
  /** Time the transfer route forwarded the address claim (epoch ms), or `null`. */
  forwardedAt: number | null;
}

/** A wallet key an account had before a social recovery commit. */
export interface PreviousWallet {
  /** Account the wallet belonged to. */
  accountId: string;
  /** Identity key of that wallet (66 lower-case hex). */
  sparkPubkey: string;
  /** Spark address (`spark1…`) of that key. */
  sparkAddress: string;
  /** Time of the commit that replaced it (epoch ms). */
  replacedAt: number;
}

/**
 * Result of {@link AuthStore.startRecoveryChallenge}: `started` stored the
 * challenge; `changed` means the account no longer holds that verified key (or
 * is session-refused); `forwarded` means a forwarded pending recovery remains.
 */
export type RecoveryStartResult = 'started' | 'changed' | 'forwarded';

/**
 * Result of {@link AuthStore.storePendingRecovery}: `stored` wrote the row;
 * `same` is the repeat of that finish (no write); `challenge` is a missing,
 * expired, foreign, or used challenge; `changed` means the account no longer
 * holds the old verified key; `pending` means the account already has one;
 * `key` and `credential` mean the new wallet key or credential id is in use.
 */
export type RecoveryStoreResult =
  'stored' | 'same' | 'challenge' | 'changed' | 'pending' | 'key' | 'credential';

/**
 * Result of {@link AuthStore.commitRecovery}: `committed` moved the account;
 * `gone` means no forwarded pending recovery with that new key exists;
 * `changed` means the account left the old key, so the pending row was dropped.
 */
export type RecoveryCommitResult = 'committed' | 'gone' | 'changed';

/**
 * Result of {@link AuthStore.putRecoveryShare}: `stored` is the first share of
 * that wallet, `replaced` overwrote one, `changed` means the key is not the
 * account's current verified key (no write).
 */
export type RecoveryShareResult = 'stored' | 'replaced' | 'changed';

/**
 * One social recovery share a holder keeps for another member, as an opaque
 * box encrypted in the holder's browser (docs/social-recovery.md). The api
 * never reads its content. The owner label is what the holder's app
 * reported; the api cannot check it against the ciphertext.
 */
export interface HeldShareBox {
  /** Box id chosen by the app, 32 lowercase hex characters. */
  id: string;
  /** Opaque ciphertext bytes (version byte, IV, AES-GCM ciphertext and tag). */
  ciphertext: Uint8Array;
  /** Account whose share the box holds, as the holder's app reported it, or `null` (no label). */
  ownerAccountId: string | null;
  /** Creation time (epoch ms); the list order. */
  createdAt: number;
  /** Time of the last create or replace of the ciphertext (epoch ms); labelling does not change it. */
  updatedAt: number;
}

/**
 * Result of {@link AuthStore.putHeldShareBox}: `created` or `replaced` wrote
 * the caller's box, `taken` means the id belongs to another account, `full`
 * that the account already has `limit` boxes, and `unknown_owner` that the
 * given owner account does not exist (all three without a write).
 */
export type HeldShareBoxPutResult = 'created' | 'replaced' | 'taken' | 'full' | 'unknown_owner';

/**
 * Result of {@link AuthStore.labelHeldShareBox}: `labeled` stored the owner
 * on a box without one, `same` found that owner already stored (no write),
 * `missing` means the caller has no box with that id, `labeled_other` that
 * the box already names a different owner, and `unknown_owner` that the
 * owner account does not exist (no write for any of the last three).
 */
export type HeldShareBoxLabelResult =
  'labeled' | 'same' | 'missing' | 'labeled_other' | 'unknown_owner';

/** One held-share box as the operator read shows it: ids and creation time, never the ciphertext. */
export interface HeldShareBoxLink {
  /** Box id. */
  id: string;
  /** Account that keeps the box. */
  holderAccountId: string;
  /** Account whose share the box holds, as the holder's app reported it, or `null` (no label). */
  ownerAccountId: string | null;
  /** Creation time (epoch ms). */
  createdAt: number;
}

/** Answer of {@link AuthStore.listHeldShareBoxLinks} for one account. */
export interface HeldShareBoxLinks {
  /** Boxes this account keeps for others, labeled or not, oldest first. */
  holds: HeldShareBoxLink[];
  /** Boxes labeled with this account (kept by other accounts), oldest first. */
  heldBy: HeldShareBoxLink[];
  /** Boxes of other holders without a label; any of them may hold a share of this account. */
  unlabeledElsewhere: number;
}

/** Stage of a passkey renew ceremony. */
export type PasskeyRenewStage = 'begin' | 'ceremony' | 'finish';

/** Outcome of a passkey renew attempt. `succeeded` is server-only. */
export type PasskeyRenewOutcome = 'failed' | 'succeeded' | 'cancelled';

/** Row written by {@link AuthStore.insertPasskeyRenewAttempt}. */
export interface PasskeyRenewAttemptInput {
  /** Opaque row id (uuid). */
  id: string;
  /** Account that started the renew. */
  accountId: string;
  /** Creation time (epoch ms). */
  createdAt: number;
  /** Ceremony stage. */
  stage: PasskeyRenewStage;
  /** Attempt result. */
  outcome: PasskeyRenewOutcome;
  /** Client exception name, or `null`. Redacted, then capped at 80. */
  errorName: string | null;
  /** Client exception code, or `null`. Redacted, then capped at 80. */
  errorCode: string | null;
  /** HTTP status when the server recorded the row, or `null`. */
  httpStatus: number | null;
  /** Safe error string, or `null`. Redacted, then capped at 500. */
  message: string | null;
  /** User-Agent header, or `null`. Redacted, then capped at 300. */
  userAgent: string | null;
  /** `platform` or `cross-platform`, or omitted when unknown. */
  authenticatorAttachment?: unknown;
  /** Comma-separated transports, or omitted. Allowlisted before storage. */
  transports?: unknown;
  /** Authenticator AAGUID, or omitted. Stored only as 32 hex chars. */
  aaguid?: unknown;
  /** Browser `prf.enabled`, or omitted. */
  prfEnabled?: unknown;
  /** Whether PRF output was present, or omitted when unknown. */
  prfPresent?: unknown;
  /** Comma-separated extension names, or omitted. Allowlisted before storage. */
  extensions?: unknown;
  /** Flags byte, or omitted. Stored only as an integer 0–255. */
  authenticatorFlags?: unknown;
  /** COSE algorithm, or omitted. Stored only inside -65536..65535. */
  publicKeyAlgorithm?: unknown;
  /** `credProps.rk`, or omitted. */
  residentKey?: unknown;
  /** hmac-secret supported, or omitted. */
  hmacSecret?: unknown;
  /** credProtect policy name or numeric code, or omitted. */
  credProtect?: unknown;
  /** Comma-separated browser capability names, or omitted. */
  clientCapabilities?: unknown;
}

/** A server-issued session bound to an account. */
export interface Session {
  /** Opaque bearer token (hex). */
  token: string;
  /** The account this session authenticates. */
  accountId: string;
  /** Issue time (epoch ms). */
  createdAt: number;
}

/**
 * Extra condition for {@link AuthStore.tryCreateSession}.
 * A passkey finish passes the credential that just authenticated so a social
 * recovery commit cannot mint a bearer for a passkey it has already replaced.
 */
export interface SessionGate {
  /** Credential id whose row must still belong to the session account. */
  passkeyCredentialId: string;
}

/**
 * Result of {@link AuthStore.setUsername} or {@link AuthStore.renameUsername}:
 * the username this write replaced, or why the write did not run.
 *
 * `{ ok: true, previous }` carries the replaced handle (`null` when none was
 * set). `{ ok: false, reason }` is `'frozen'` when {@link AuthStore.setUsername}
 * refuses a verified wallet, `'taken'` when another account owns the username,
 * or `'missing'` when the account does not exist.
 */
export type SetUsernameResult =
  { ok: true; previous: string | null } | { ok: false; reason: 'frozen' | 'taken' | 'missing' };

/**
 * Persistence port for the auth subsystem. In-memory and Postgres adapters
 * implement the same async contract so domain logic does not branch on storage.
 */
export interface AuthStore {
  /** Persist a new account. */
  createAccount(account: Account): Promise<void>;
  /**
   * Overwrite a stored account. A `viewKey`, non-null `linkingKey`,
   * or `username` (`lower(trim)`) owned
   * by another id is refused (in-memory no-op; Postgres via `UPDATE`
   * matching no row or swallowed unique_violation). A stored non-blank username
   * is kept, and so is the username of an account with a verified wallet
   * (`sparkPubkeyVerifiedAt` set); only a blank one is filled, so a write from
   * an older snapshot cannot undo a rename. Member renames go through
   * {@link AuthStore.setUsername}; operator renames go through
   * {@link AuthStore.renameUsername}. The other
   * fields are written. Wallet columns (`sparkPubkey`, `sparkPubkeyVerifiedAt`)
   * are never written here. `walletIntroSeen` is only ever raised to true
   * (a stale `false` does not clear a stored `true`); `hadExternalWallet` is
   * never written.
   */
  updateAccount(account: Account): Promise<void>;
  /**
   * Set the username of an account whose wallet is not verified yet, as one
   * atomic step, and report the username it replaced.
   *
   * @param accountId - Account id.
   * @param username - Normalized username (see `normalizeUsername`).
   * @returns `{ ok: true, previous }` with the replaced username (`null` when
   *   none was set); `{ ok: false, reason }` with `'frozen'` when the wallet is
   *   verified, `'taken'` when another account owns the username, `'missing'`
   *   when the account does not exist.
   */
  setUsername(accountId: string, username: string): Promise<SetUsernameResult>;
  /**
   * Operator rename of an account, including an account whose wallet is
   * verified. Reports the username it replaced.
   *
   * The caller validates the username with `normalizeUsername`; this method
   * only enforces the store's case-insensitive uniqueness and existence rules.
   *
   * @param accountId - Account id.
   * @param username - Normalized username (see `normalizeUsername`).
   * @returns `{ ok: true, previous }` with the replaced username (`null` when
   *   none was set); `{ ok: false, reason }` with `'taken'` when another
   *   account owns the username, or `'missing'` when the account does not exist.
   */
  renameUsername(accountId: string, username: string): Promise<SetUsernameResult>;
  /**
   * Set `walletBackupSeenAt` to `now` when it is still null. Other columns
   * stay unchanged.
   *
   * @param accountId - Account to mark.
   * @param now - Epoch ms for the first write.
   * @returns `{ account, wrote }`, or `undefined` when the id is unknown.
   *   `wrote` is true only when this call stored the timestamp.
   */
  markWalletBackupSeen(
    accountId: string,
    now: number,
  ): Promise<{ account: Account; wrote: boolean } | undefined>;
  /**
   * Store `sparkPubkey` as the account's wallet key while the account has no verified wallet.
   * Writes only when the account has `walletRequired` true, a non-blank username, and
   * `sparkPubkeyVerifiedAt` null. The Postgres adapter also stores `spark_address`
   * (`encodeSparkAddress(sparkPubkey)`) in the same write. Other columns stay unchanged. An
   * unverified value is not exclusive: two accounts may hold the same unverified key.
   * @returns `{ account, wrote }`, or `undefined` when the id is unknown.
   */
  claimSparkPubkey(
    accountId: string,
    sparkPubkey: string,
  ): Promise<{ account: Account; wrote: boolean } | undefined>;
  /**
   * Mark the account's wallet key verified. One conditional write: only when the row has this id,
   * this `sparkPubkey`, a null `sparkPubkeyVerifiedAt`, and `lower(trim(username)) = username`.
   * A second account verified on the same key is refused (unique index / in-memory scan).
   * @returns `true` only when this call stored the timestamp.
   */
  markSparkPubkeyVerified(
    accountId: string,
    sparkPubkey: string,
    username: string,
    now: number,
  ): Promise<boolean>;
  /** The account whose verified wallet key is `sparkPubkey`, or `undefined`. At most one row matches. */
  getAccountByVerifiedSparkPubkey(sparkPubkey: string): Promise<Account | undefined>;
  /** Whether any account holds `sparkPubkey` as its claimed or verified wallet key. */
  isSparkPubkeyClaimed(sparkPubkey: string): Promise<boolean>;
  /**
   * Persist one passkey renew attempt. Caps and redacts client fields.
   * Does not change the account row.
   *
   * @param input - Row to store (`acknowledged_at` starts null).
   */
  insertPasskeyRenewAttempt(input: PasskeyRenewAttemptInput): Promise<void>;
  /**
   * Set `acknowledged_at` on this account's failed rows that are still
   * unacknowledged. Succeeded and cancelled rows are left unchanged.
   *
   * @param accountId - Account whose failures to acknowledge.
   * @param now - Epoch ms stored as `acknowledged_at`.
   */
  acknowledgePasskeyRenewFailures(accountId: string, now: number): Promise<void>;
  /**
   * Whether this account has a failed renew row that is not acknowledged.
   *
   * @param accountId - Account to inspect.
   * @returns `true` only when such a row exists.
   */
  hasUnacknowledgedPasskeyRenewFailure(accountId: string): Promise<boolean>;
  /**
   * Error name of the newest unacknowledged failed renew, or `null`.
   *
   * @param accountId - Account to inspect.
   * @returns The stored name, or `null` when no such row exists.
   */
  latestUnacknowledgedPasskeyRenewErrorName(accountId: string): Promise<string | null>;
  /**
   * Whether this account has a failed renew row that was acknowledged.
   * This is only the row predicate. Owner JSON `passkeyRenewClosed` is
   * true only when this is true and `walletRequired` is not true.
   * The account row is unchanged.
   *
   * @param accountId - Account to inspect.
   * @returns `true` only when such a row exists.
   */
  hasAcknowledgedPasskeyRenewFailure(accountId: string): Promise<boolean>;
  /**
   * Delete this account's failed renew rows, acknowledged or not.
   * Succeeded and cancelled rows stay. Does not change the account row.
   * After this, `passkeyRenewFailed` and `passkeyRenewClosed` are both false
   * while `walletRequired` is not true, so the blocking renew dialog opens
   * again at the explanation.
   *
   * @param accountId - Account whose failed rows to remove.
   * @returns How many failed rows were removed.
   */
  deleteFailedPasskeyRenewAttempts(accountId: string): Promise<number>;
  /**
   * Set `locale` on the account. When `onlyIfUnset` is true, write only while
   * the stored value is still null. Other columns stay unchanged.
   *
   * @param accountId - Account to update.
   * @param locale - UI language to store.
   * @param onlyIfUnset - When true, skip the write if a value is already stored.
   * @returns `{ account, wrote }`, or `undefined` when the id is unknown.
   *   `wrote` is true when this call stored `locale`.
   */
  setAccountLocale(
    accountId: string,
    locale: AccountLocale,
    onlyIfUnset: boolean,
  ): Promise<{ account: Account; wrote: boolean } | undefined>;
  /**
   * Set `fiat` on the account. When `onlyIfUnset` is true, write only while
   * the stored value is still null. Other columns stay unchanged.
   *
   * @param accountId - Account to update.
   * @param fiat - Fiat display currency to store.
   * @param onlyIfUnset - When true, skip the write if a value is already stored.
   * @returns `{ account, wrote }`, or `undefined` when the id is unknown.
   *   `wrote` is true when this call stored `fiat`.
   */
  setAccountFiat(
    accountId: string,
    fiat: AccountFiat,
    onlyIfUnset: boolean,
  ): Promise<{ account: Account; wrote: boolean } | undefined>;
  /**
   * Set `profileMessageId` to `nextId` only when the stored pointer still
   * matches `expectedId`. Does not change other columns. Does not touch
   * viewKey or linkingKey indexes.
   *
   * `undefined` and `null` stored pointers both match `expectedId === null`.
   *
   * @param accountId - Account id.
   * @param expectedId - Missing or blank pointer as `null`; a hidden id as
   *   the stored string.
   * @param nextId - Profile-note id to store on success.
   * @returns `true` when this caller's `nextId` is now stored; `false` when
   *   the account is unknown or the stored pointer is not `expectedId`.
   */
  claimProfileMessageId(
    accountId: string,
    expectedId: string | null,
    nextId: string,
  ): Promise<boolean>;
  /** Look up an account by id, or `undefined` if unknown. */
  getAccount(id: string): Promise<Account | undefined>;
  /**
   * Look up several accounts by id in one call.
   *
   * @param ids - Account ids; duplicates and unknown ids are allowed.
   * @returns The known accounts, each once, in no particular order.
   */
  getAccounts(ids: readonly string[]): Promise<Account[]>;
  /**
   * Up to two stored account ids whose string form starts with `prefix`
   * (case-insensitive). Does not consult view keys, linking keys, or pubkeys.
   * Does not require a UUID.
   *
   * @param prefix - Hex prefix; lowercased, not trimmed.
   * @returns At most two id strings in stored form.
   */
  listIdsByPrefix(prefix: string): Promise<string[]>;
  /**
   * Look up an account by its durable view key, or `undefined` if unknown.
   * Used by the public capability URL; never mints a session.
   */
  getAccountByViewKey(viewKey: string): Promise<Account | undefined>;
  /**
   * Look up an account by username (`lower(trim)` match). Rows with a
   * null/undefined/blank `username` are skipped. At most one row matches
   * (unique index in Postgres; in-memory create/update refuse a taken handle).
   */
  getAccountByUsername(username: string): Promise<Account | undefined>;
  /**
   * Accounts `mentionAccountMatches` accepts for `prefix`, for `@` suggestions.
   *
   * `prefix` is already `""` or a normalised prefix; do not re-validate, trim,
   * or lowercase it. Empty prefix matches every account that has a non-blank
   * username. Otherwise the token must start the trimmed username, a username
   * segment split on `.` `_` `-`, the trimmed display name, or a display-name
   * word split on space `.` `_` `-`. At most `limit` rows. Order is
   * `lower(trim(username))` ascending, then `id` ascending. Skip null,
   * undefined, and blank (trim-empty) usernames. `username` in the result is
   * the stored handle (not lowercased, not trimmed). `name` is the trimmed
   * display name, or the stored username when the display name is null or
   * blank (trim-empty). The match sees the stored display name, not that
   * fallback.
   *
   * @param prefix - Already `""` or a normalised prefix.
   * @param limit - Maximum rows to return.
   * @returns Matching `{ id, username, name }` rows.
   */
  listAccountsByUsernamePrefix(
    prefix: string,
    limit: number,
  ): Promise<{ id: string; username: string; name: string }[]>;
  /**
   * Look up an account by custodial Nostr pubkey (case-insensitive hex).
   * Unique index in Postgres; in-memory scans `#nostrKeys`.
   */
  getAccountByPubkey(pubkey: string): Promise<Account | undefined>;
  /**
   * Whether `pubkey` is a retired custodial Nostr key of a member or a shop
   * (`nostr_retired_key`, kept by KEK rotation). Such a key belongs to
   * 21.gifts, so an event it signed is never treated as an outside zapper's,
   * and it is never attributed to its owner either (lookups by pubkey use only
   * the current key). Postgres reads `nostr_retired_key` by its pubkey index;
   * a memory boot never rotates and holds no retired key.
   */
  isRetiredNostrPubkey(pubkey: string): Promise<boolean>;
  /**
   * Whether the account already has at least one passkey credential.
   * Used to refuse a second claim on a provisioned profile.
   */
  accountHasPasskey(accountId: string): Promise<boolean>;
  /**
   * Drop an account row. Used to roll back `finishPasskeyRegistration` when
   * the credential insert loses a duplicate-id race.
   */
  deleteAccount(id: string): Promise<void>;
  /**
   * Every stored account, oldest first (then `id` ascending).
   * Used by the operator debug listing. Does not embed session tokens
   * (GET `/debug/accounts/:id` and dump table `auth_session` do).
   */
  listAccounts(): Promise<Account[]>;
  /**
   * Lower-cased local part of each account's legacy external payout address
   * (`account.lightning_address`), keyed by account id. Accounts without one
   * are left out. Omitted on stores that never hold a legacy address.
   */
  listLegacyPayoutHandles?(): Promise<Map<string, string>>;
  /** Every stored passkey credential (operator dump / account detail). */
  listPasskeyCredentials(): Promise<PasskeyCredential[]>;
  /** Every stored session (operator dump / account detail). */
  listSessions(): Promise<Session[]>;
  /** Every stored passkey challenge (operator dump / account detail). */
  listPasskeyChallenges(): Promise<PasskeyChallenge[]>;
  /**
   * Every account row's Nostr columns (pubkey may be null; kek/custody are the stored defaults).
   * In-memory `createdAt` is `null` when the adapter does not store it.
   */
  listNostrKeys(): Promise<NostrKeyListRow[]>;
  /** Persist a new session. Does not consult `sessionRefused`. */
  createSession(session: Session): Promise<void>;
  /**
   * Insert a session only when the account exists and `sessionRefused` is
   * not true. Used by {@link issueSession} so a concurrent flag flip cannot
   * mint a bearer. When `gate` is set, the credential must still belong to
   * that account. The Postgres adapter locks the account row for that insert
   * so {@link AuthStore.commitRecovery} cannot commit between the check and
   * the write.
   *
   * @returns `false` when no session row was written.
   */
  tryCreateSession(session: Session, gate?: SessionGate): Promise<boolean>;
  /**
   * Set only `sessionRefused`. Other columns stay unchanged.
   *
   * @returns The updated account, or `undefined` when the id is unknown.
   */
  setSessionRefused(accountId: string, refused: boolean): Promise<Account | undefined>;
  /** Look up a session by token, or `undefined` if unknown. */
  getSession(token: string): Promise<Session | undefined>;
  /**
   * Delete every session row (operator `DELETE /debug/sessions`). Bearers
   * that held one answer 401 from then on.
   *
   * @returns How many rows were deleted.
   */
  deleteAllSessions(): Promise<number>;
  /** Persist a freshly issued passkey ceremony challenge. */
  createPasskeyChallenge(challenge: PasskeyChallenge): Promise<void>;
  /** Look up a passkey challenge by id, or `undefined` if unknown. */
  getPasskeyChallenge(id: string): Promise<PasskeyChallenge | undefined>;
  /**
   * Mark a passkey challenge consumed. Returns false when the row is missing
   * or already consumed so concurrent finishes cannot mint two sessions.
   */
  updatePasskeyChallenge(challenge: PasskeyChallenge): Promise<boolean>;
  /**
   * Persist a verified passkey credential. Returns false when the id is
   * already stored or this account already has a credential so two adapters
   * reject duplicates the same way.
   */
  createPasskeyCredential(credential: PasskeyCredential): Promise<boolean>;
  /**
   * Persist the account's first passkey and set `walletRequired: true` in the
   * same write. Returns false when this account already has a credential, the
   * credential id is taken, the account is missing, or the account is
   * session-refused.
   */
  createFirstPasskeyCredential(credential: PasskeyCredential): Promise<boolean>;
  /**
   * Persist an additional passkey for an account that does not yet have a
   * seed (`walletRequired` not true) and set `walletRequired: true` in the
   * same write. Leaves `walletBackupSeenAt` unchanged. Returns false when
   * the account is missing, session-refused, already `walletRequired`, or
   * the credential id is taken.
   */
  addSeedPasskeyCredential(credential: PasskeyCredential): Promise<boolean>;
  /** Look up a passkey credential by id, or `undefined` if unknown. */
  getPasskeyCredential(credentialId: string): Promise<PasskeyCredential | undefined>;
  /**
   * Look up this account's newest passkey credential (`createdAt` descending,
   * then `credentialId` descending), or `undefined` if none.
   */
  getPasskeyCredentialForAccount(accountId: string): Promise<PasskeyCredential | undefined>;
  /**
   * Replace this account's single credential.
   * Returns false when the account has no credential, when the new
   * credentialId is already stored for a different account, or when the
   * delete+insert does not land.
   * On success the old row is gone and `credential` is stored.
   */
  replacePasskeyCredential(credential: PasskeyCredential): Promise<boolean>;
  /**
   * Atomically advance `signCount` for clone detection.
   * Succeeds only when `(newCount === 0 && stored === 0)` or `newCount > stored`.
   * Does not rebind `accountId` or `publicKey`. Returns false when the row is
   * missing or the CAS predicate fails.
   */
  updatePasskeyCredential(credential: PasskeyCredential): Promise<boolean>;
  /** Hex pubkey for the account, or `undefined` when none. */
  getNostrPublicKey(accountId: string): Promise<string | undefined>;
  /** Encrypted nsec envelope, or `undefined` when none. Never plaintext. */
  getNostrSecret(accountId: string): Promise<Uint8Array | undefined>;
  /**
   * Persist key material only when the account has no pubkey yet.
   *
   * @returns `inserted` on first write, `exists` when a pubkey was already set.
   */
  setNostrKeyIfAbsent(accountId: string, record: NostrKeyRecord): Promise<'inserted' | 'exists'>;
  /**
   * Account ids with no Nostr pubkey yet, oldest first, capped at `limit`.
   */
  listAccountIdsWithoutNostrKey(limit: number): Promise<string[]>;
  /**
   * Account ids at the moderator rank or above.
   *
   * `verified` is not staff. Used by GET `/messages?mode=active` so unpaid
   * staff notes stay on the Active feed without selecting `account` per row.
   *
   * @returns Ids at the moderator rank or above (order unspecified).
   */
  listStaffAccountIds(): Promise<string[]>;
  /**
   * The account's pending social recovery, unless it expired (unforwarded and
   * older than `CHALLENGE_TTL_MS`).
   *
   * @param accountId - Account id.
   * @param now - Epoch ms of the read.
   * @returns The pending recovery, or `undefined`.
   */
  getPendingRecovery(accountId: string, now: number): Promise<PendingRecovery | undefined>;
  /**
   * The pending social recovery whose new wallet key is `sparkPubkey`, unless
   * it expired.
   *
   * @param sparkPubkey - New wallet key (66 lower-case hex).
   * @param now - Epoch ms of the read.
   * @returns The pending recovery, or `undefined`.
   */
  getPendingRecoveryByNewSparkPubkey(
    sparkPubkey: string,
    now: number,
  ): Promise<PendingRecovery | undefined>;
  /**
   * The pending social recovery of the new passkey `credentialId`, unless it
   * expired.
   *
   * @param credentialId - Credential id of the new passkey (base64url).
   * @param now - Epoch ms of the read.
   * @returns The pending recovery, or `undefined`.
   */
  getPendingRecoveryByCredentialId(
    credentialId: string,
    now: number,
  ): Promise<PendingRecovery | undefined>;
  /**
   * Begin a social recovery ceremony as one locked step per account. Needs the
   * account to hold `oldSparkPubkey` as its verified wallet key and not to be
   * session-refused (else `changed`, no write). A forwarded pending recovery
   * gives `forwarded` (no write). Otherwise it deletes an unforwarded pending
   * recovery of any age, consumes every open `recovery` challenge of the
   * account, evicts expired challenges, and stores `challenge`.
   *
   * @param input - Account, its verified old key, the new `recovery` challenge
   *   (`consumed: false`), and the epoch ms of the step.
   * @returns `started`, `changed`, or `forwarded`.
   * @throws When the Postgres adapter has no transaction port.
   */
  startRecoveryChallenge(input: {
    accountId: string;
    oldSparkPubkey: string;
    challenge: PasskeyChallenge;
    now: number;
  }): Promise<RecoveryStartResult>;
  /**
   * Store the finish's pending recovery and consume its challenge as one
   * locked step per account. Checks in order: the account still holds
   * `pending.oldSparkPubkey` verified and is not session-refused (`changed`);
   * the challenge exists with type `recovery`, this account, and is not
   * expired (`challenge`); expired pending recoveries of every account are
   * deleted; a consumed challenge answers `same` when the account's pending
   * recovery has this credential id and new key, else `challenge`; any pending
   * recovery of the account gives `pending`; the new key held by an account,
   * a previous wallet, or another pending recovery gives `key`; the credential
   * id stored or pending gives `credential`. Then it consumes the challenge and
   * inserts `pending` with `forwardedAt` null.
   *
   * @param input - Challenge id, the pending recovery, and the epoch ms of the step.
   * @returns One of {@link RecoveryStoreResult}.
   * @throws When the Postgres adapter has no transaction port, or when the
   *   insert hits a unique index (not mapped; the caller answers 503).
   */
  storePendingRecovery(input: {
    challengeId: string;
    pending: PendingRecovery;
    now: number;
  }): Promise<RecoveryStoreResult>;
  /**
   * Admit the transfer route's forward as one locked step per account: the
   * pending recovery with this new key must be unforwarded, unexpired, and
   * authorized by `oldSparkPubkey`; the account must still hold that key
   * verified, not be session-refused, and have the username `username`
   * (`lower(trim)` match). Sets `forwardedAt` to `now` in the same step.
   *
   * @param input - New key (path key), old key, normalized username, and epoch ms.
   * @returns The forwarded pending recovery, or `undefined` with no write.
   * @throws When the Postgres adapter has no transaction port.
   */
  markRecoveryForwarded(input: {
    newSparkPubkey: string;
    oldSparkPubkey: string;
    username: string;
    now: number;
  }): Promise<PendingRecovery | undefined>;
  /**
   * Commit a forwarded pending recovery in one step: add the old key and its
   * Spark address to the previous wallets, replace every passkey credential of
   * the account with the pending one, delete every session and push
   * subscription of the account, store the new key (and its Spark address) as
   * the wallet key with `walletRequired` true while keeping
   * `sparkPubkeyVerifiedAt`, record `now` as the time the new wallet became
   * current (Postgres: `account.spark_pubkey_current_since`, which dropping a
   * previous wallet does not change), consume open `recovery` challenges, and
   * delete the pending row. Username, `sessionRefused`, the Nostr key, and the stored
   * recovery shares stay.
   *
   * @param input - Account, the pending recovery's new key, and epoch ms of the commit.
   * @returns `committed`; `gone` without a forwarded pending recovery with that
   *   new key; `changed` (pending row deleted) when the account left the old key.
   * @throws When the Postgres adapter has no transaction port, or on a unique
   *   violation (rolled back).
   */
  commitRecovery(input: {
    accountId: string;
    newSparkPubkey: string;
    now: number;
  }): Promise<RecoveryCommitResult>;
  /**
   * Delete the account's pending recovery only when its new key is
   * `newSparkPubkey`. One conditional write.
   *
   * @param input - Account and new key.
   * @returns Whether a row was deleted.
   */
  dropPendingRecovery(input: { accountId: string; newSparkPubkey: string }): Promise<boolean>;
  /**
   * The newest previous wallet with this key (`replacedAt` descending, then
   * account id descending).
   *
   * @param sparkPubkey - Wallet key (66 lower-case hex).
   * @returns The previous wallet, or `undefined`.
   */
  getPreviousWalletBySparkPubkey(sparkPubkey: string): Promise<PreviousWallet | undefined>;
  /**
   * The account's previous wallets, newest first (`replacedAt` descending,
   * then `sparkPubkey` ascending).
   *
   * @param accountId - Account id.
   * @returns The previous wallets (empty when none).
   */
  listPreviousWallets(accountId: string): Promise<PreviousWallet[]>;
  /**
   * Delete one previous wallet of the account together with the account's
   * recovery share of that key, in one statement.
   *
   * @param accountId - Account id.
   * @param sparkPubkey - Key of the previous wallet.
   * @returns Whether a previous wallet was deleted (the share goes only then).
   */
  dropPreviousWallet(accountId: string, sparkPubkey: string): Promise<boolean>;
  /**
   * Store the encrypted 21.gifts recovery share of the account's current
   * verified wallet as one locked step per account. Upserts by
   * `(accountId, sparkPubkey)` and sets the stored time to `now`.
   *
   * @param input - Account, its wallet key, the share envelope, and epoch ms.
   * @returns `stored`, `replaced`, or `changed` when `sparkPubkey` is not the
   *   account's verified wallet key (no write).
   * @throws When the Postgres adapter has no transaction port.
   */
  putRecoveryShare(input: {
    accountId: string;
    sparkPubkey: string;
    ciphertext: Uint8Array;
    now: number;
  }): Promise<RecoveryShareResult>;
  /**
   * Whether a recovery share is stored for the account's current
   * `sparkPubkey` while that key is verified. Never reads the ciphertext.
   *
   * @param accountId - Account id.
   * @returns `true` only in that case.
   */
  hasRecoveryShareForVerifiedWallet(accountId: string): Promise<boolean>;
  /**
   * The account's held-share boxes, oldest first (creation time, then id).
   *
   * @param accountId - Holder account id.
   * @returns Copies of the boxes; empty when there are none.
   */
  listHeldShareBoxes(accountId: string): Promise<HeldShareBox[]>;
  /**
   * Create or replace one held-share box of the account as one locked step
   * per account. A replace keeps the creation time and sets the update time
   * to `now`. With `ownerAccountId` the box's owner label is set to it (also
   * over a different stored label); without it a new box has no label and a
   * replace keeps the stored one.
   *
   * @param input - Holder account, box id, ciphertext, epoch ms, the most
   *   boxes an account may have, and the optional owner account id (the
   *   caller has already refused the holder's own id).
   * @returns `created`, `replaced`, `taken` when another account has that id,
   *   `full` when a create would exceed `limit`, or `unknown_owner` when the
   *   owner account does not exist (no write for the last three).
   * @throws When the Postgres adapter has no transaction port.
   */
  putHeldShareBox(input: {
    accountId: string;
    id: string;
    ciphertext: Uint8Array;
    now: number;
    limit: number;
    ownerAccountId?: string;
  }): Promise<HeldShareBoxPutResult>;
  /**
   * Set the owner label of one of the account's boxes as one locked step per
   * account. Writes only `owner_account_id` of a box that has none: never the
   * ciphertext, the creation time or the update time.
   *
   * @param input - Holder account, box id, and owner account id (the caller
   *   has already refused the holder's own id).
   * @returns See {@link HeldShareBoxLabelResult}.
   * @throws When the Postgres adapter has no transaction port.
   */
  labelHeldShareBox(input: {
    accountId: string;
    id: string;
    ownerAccountId: string;
  }): Promise<HeldShareBoxLabelResult>;
  /**
   * Operator read: the boxes the account keeps for others and the boxes
   * other accounts keep labeled with it, without ciphertexts.
   *
   * @param accountId - Account id.
   * @returns Both lists oldest first (creation time, then id) and the count of
   *   other holders' boxes without a label.
   */
  listHeldShareBoxLinks(accountId: string): Promise<HeldShareBoxLinks>;
  /**
   * Delete one held-share box of the account. A box of another account or an
   * unknown id changes nothing.
   *
   * @param accountId - Holder account id.
   * @param id - Box id.
   */
  deleteHeldShareBox(accountId: string, id: string): Promise<void>;
}

/** Stored custodial (or later user-owned) Nostr key material. Not on {@link Account}. */
export interface NostrKeyRecord {
  /** NIP-01 pubkey, 64 lowercase hex. */
  pubkey: string;
  /** AES-GCM envelope (`version || kek_id || nonce || ciphertext+tag`). */
  ciphertext: Uint8Array;
  /** Envelope kek id (v1 = 1). */
  kekId: number;
  /** Custody mode. v1 is always `custodial`. */
  custody: 'custodial' | 'user';
}

/** One listed Nostr column set for operator debug (every account row). */
export interface NostrKeyListRow {
  /** Owning account id. */
  accountId: string;
  /** Stored Nostr columns (ciphertext is a copy; pubkey may be null). */
  record: {
    /** NIP-01 pubkey, or `null` when `nostr_pubkey` is SQL null. */
    pubkey: string | null;
    /** AES-GCM envelope bytes (empty when the blob is missing). */
    ciphertext: Uint8Array;
    /** Envelope kek id (Postgres default 1). */
    kekId: number;
    /** Custody mode (Postgres default `custodial`). */
    custody: 'custodial' | 'user';
  };
  /** Key creation time (epoch ms), or `null` when the adapter does not store it. */
  createdAt: number | null;
}

/**
 * Process-local, non-durable {@link AuthStore} for v1. Expired passkey
 * challenges and sessions are evicted on write so minting cannot grow memory
 * without bound.
 */
export class InMemoryAuthStore implements AuthStore {
  readonly #accounts = new Map<string, Account>();
  readonly #accountsByLinkingKey = new Map<string, string>();
  readonly #accountsByViewKey = new Map<string, string>();
  readonly #sessions = new Map<string, Session>();
  readonly #passkeyChallenges = new Map<string, PasskeyChallenge>();
  readonly #passkeyCredentials = new Map<string, PasskeyCredential>();
  readonly #nostrKeys = new Map<string, NostrKeyRecord>();
  readonly #passkeyRenewAttempts: StoredPasskeyRenewAttempt[] = [];
  /** Pending social recoveries by account id. */
  readonly #pendingRecoveries = new Map<string, PendingRecovery>();
  /** Previous wallets by `${accountId}:${sparkPubkey}`. */
  readonly #previousWallets = new Map<string, PreviousWallet>();
  /**
   * When the current wallet became current, by account id (Postgres:
   * `account.spark_pubkey_current_since`). Set on verification and on a
   * recovery commit; dropping a previous wallet leaves it unchanged.
   */
  readonly #walletCurrentSince = new Map<string, number>();
  /** Recovery share envelopes by `${accountId}:${sparkPubkey}`. */
  readonly #recoveryShares = new Map<string, { ciphertext: Uint8Array; storedAt: number }>();
  /** Held-share boxes by box id, with their holder account id. */
  readonly #heldShareBoxes = new Map<string, HeldShareBox & { accountId: string }>();
  /** Push subscriptions a recovery commit deletes; unset until {@link usePushStore}. */
  #pushStore: InMemoryPushStore | undefined;

  /**
   * Link the in-memory push store whose subscriptions {@link commitRecovery}
   * deletes for the recovered account. `createApp` calls it when both default
   * stores are in memory.
   *
   * @param push - Push store of the same process.
   */
  usePushStore(push: InMemoryPushStore): void {
    this.#pushStore = push;
  }

  async createAccount(account: Account): Promise<void> {
    if (this.#accountsByViewKey.has(account.viewKey)) {
      return;
    }
    if (account.linkingKey !== null && this.#accountsByLinkingKey.has(account.linkingKey)) {
      return;
    }
    if (this.#usernameTaken(account.username, account.id)) {
      return;
    }
    if (account.isPlatform === true) {
      this.#clearPlatformExcept(account.id);
    }
    this.#accounts.set(account.id, {
      ...account,
      sessionRefused: account.sessionRefused === true,
      notifyHearts: account.notifyHearts !== false,
      heartSats: parseHeartSats(account.heartSats),
      locale: null,
      fiat: null,
      sparkPubkey: null,
      sparkPubkeyVerifiedAt: null,
    });
    this.#accountsByViewKey.set(account.viewKey, account.id);
    if (account.linkingKey !== null) {
      this.#accountsByLinkingKey.set(account.linkingKey, account.id);
    }
  }

  async markWalletBackupSeen(
    accountId: string,
    now: number,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const current = this.#accounts.get(accountId);
    if (current === undefined) {
      return undefined;
    }
    if (current.walletBackupSeenAt !== null && current.walletBackupSeenAt !== undefined) {
      return { account: current, wrote: false };
    }
    const updated: Account = { ...current, walletBackupSeenAt: now };
    this.#accounts.set(accountId, updated);
    return { account: updated, wrote: true };
  }

  async claimSparkPubkey(
    accountId: string,
    sparkPubkey: string,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const current = this.#accounts.get(accountId);
    if (current === undefined) {
      return undefined;
    }
    const username = current.username;
    const blankUsername = username === null || username === undefined || username.trim() === '';
    const verified =
      current.sparkPubkeyVerifiedAt !== null && current.sparkPubkeyVerifiedAt !== undefined;
    if (current.walletRequired !== true || blankUsername || verified) {
      return { account: current, wrote: false };
    }
    const updated: Account = { ...current, sparkPubkey };
    this.#accounts.set(accountId, updated);
    return { account: updated, wrote: true };
  }

  async markSparkPubkeyVerified(
    accountId: string,
    sparkPubkey: string,
    username: string,
    now: number,
  ): Promise<boolean> {
    for (const other of this.#accounts.values()) {
      if (
        other.id !== accountId &&
        other.sparkPubkey === sparkPubkey &&
        other.sparkPubkeyVerifiedAt !== null &&
        other.sparkPubkeyVerifiedAt !== undefined
      ) {
        return false;
      }
    }
    const current = this.#accounts.get(accountId);
    if (current === undefined) {
      return false;
    }
    if (current.sparkPubkey !== sparkPubkey) {
      return false;
    }
    if (current.sparkPubkeyVerifiedAt !== null && current.sparkPubkeyVerifiedAt !== undefined) {
      return false;
    }
    const storedUsername = current.username;
    if (
      storedUsername === null ||
      storedUsername === undefined ||
      storedUsername.trim().toLowerCase() !== username
    ) {
      return false;
    }
    this.#accounts.set(accountId, { ...current, sparkPubkeyVerifiedAt: now });
    this.#walletCurrentSince.set(accountId, now);
    return true;
  }

  /**
   * Epoch ms when the account's current wallet became current, the in-memory
   * counterpart of `account.spark_pubkey_current_since`: the time of the
   * verification or of the latest recovery commit. Null without a verified
   * wallet (only those two writes verify or replace one here). Dropping a
   * previous wallet does not change it.
   *
   * @param accountId - Account id.
   * @returns Epoch ms, or null.
   */
  sparkPubkeyCurrentSince(accountId: string): number | null {
    return this.#walletCurrentSince.get(accountId) ?? null;
  }

  async getAccountByVerifiedSparkPubkey(sparkPubkey: string): Promise<Account | undefined> {
    for (const account of this.#accounts.values()) {
      if (
        account.sparkPubkey === sparkPubkey &&
        account.sparkPubkeyVerifiedAt !== null &&
        account.sparkPubkeyVerifiedAt !== undefined
      ) {
        return account;
      }
    }
    return undefined;
  }

  async isSparkPubkeyClaimed(sparkPubkey: string): Promise<boolean> {
    for (const account of this.#accounts.values()) {
      if (account.sparkPubkey === sparkPubkey) {
        return true;
      }
    }
    return false;
  }

  async insertPasskeyRenewAttempt(input: PasskeyRenewAttemptInput): Promise<void> {
    const debug = sanitizePasskeyRenewDebug({
      authenticatorAttachment: input.authenticatorAttachment ?? null,
      transports: input.transports ?? null,
      aaguid: input.aaguid ?? null,
      prfEnabled: input.prfEnabled ?? null,
      prfPresent: input.prfPresent ?? null,
      extensions: input.extensions ?? null,
      authenticatorFlags: input.authenticatorFlags ?? null,
      publicKeyAlgorithm: input.publicKeyAlgorithm ?? null,
      residentKey: input.residentKey ?? null,
      hmacSecret: input.hmacSecret ?? null,
      credProtect: input.credProtect ?? null,
      clientCapabilities: input.clientCapabilities ?? null,
    });
    this.#passkeyRenewAttempts.push({
      id: input.id,
      accountId: input.accountId,
      createdAt: input.createdAt,
      stage: input.stage,
      outcome: input.outcome,
      errorName: redactPasskeyRenewField(input.errorName, 80),
      errorCode: redactPasskeyRenewField(input.errorCode, 80),
      httpStatus: input.httpStatus,
      message: redactPasskeyRenewField(input.message, 500),
      userAgent: redactPasskeyRenewField(input.userAgent, 300),
      authenticatorAttachment: debug.authenticatorAttachment,
      transports: debug.transports,
      aaguid: debug.aaguid,
      prfEnabled: debug.prfEnabled,
      prfPresent: debug.prfPresent,
      extensions: debug.extensions,
      authenticatorFlags: debug.authenticatorFlags,
      publicKeyAlgorithm: debug.publicKeyAlgorithm,
      residentKey: debug.residentKey,
      hmacSecret: debug.hmacSecret,
      credProtect: debug.credProtect,
      clientCapabilities: debug.clientCapabilities,
      acknowledgedAt: null,
    });
  }

  async acknowledgePasskeyRenewFailures(accountId: string, now: number): Promise<void> {
    for (const row of this.#passkeyRenewAttempts) {
      if (row.accountId === accountId && row.outcome === 'failed' && row.acknowledgedAt === null) {
        row.acknowledgedAt = now;
      }
    }
  }

  async hasUnacknowledgedPasskeyRenewFailure(accountId: string): Promise<boolean> {
    return this.#passkeyRenewAttempts.some(
      (row) =>
        row.accountId === accountId && row.outcome === 'failed' && row.acknowledgedAt === null,
    );
  }

  async hasAcknowledgedPasskeyRenewFailure(accountId: string): Promise<boolean> {
    return this.#passkeyRenewAttempts.some(
      (row) =>
        row.accountId === accountId && row.outcome === 'failed' && row.acknowledgedAt !== null,
    );
  }

  async deleteFailedPasskeyRenewAttempts(accountId: string): Promise<number> {
    let deleted = 0;
    let index = this.#passkeyRenewAttempts.findIndex(
      (row) => row.accountId === accountId && row.outcome === 'failed',
    );
    while (index >= 0) {
      this.#passkeyRenewAttempts.splice(index, 1);
      deleted += 1;
      index = this.#passkeyRenewAttempts.findIndex(
        (row) => row.accountId === accountId && row.outcome === 'failed',
      );
    }
    return deleted;
  }

  async latestUnacknowledgedPasskeyRenewErrorName(accountId: string): Promise<string | null> {
    let best: StoredPasskeyRenewAttempt | undefined;
    for (const row of this.#passkeyRenewAttempts) {
      if (row.accountId !== accountId || row.outcome !== 'failed' || row.acknowledgedAt !== null) {
        continue;
      }
      if (
        best === undefined ||
        row.createdAt > best.createdAt ||
        (row.createdAt === best.createdAt && row.id > best.id)
      ) {
        best = row;
      }
    }
    return best?.errorName ?? null;
  }

  async setAccountLocale(
    accountId: string,
    locale: AccountLocale,
    onlyIfUnset: boolean,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const current = this.#accounts.get(accountId);
    if (current === undefined) {
      return undefined;
    }
    if (onlyIfUnset && current.locale !== null && current.locale !== undefined) {
      return { account: current, wrote: false };
    }
    const updated: Account = { ...current, locale };
    this.#accounts.set(accountId, updated);
    return { account: updated, wrote: true };
  }

  async setAccountFiat(
    accountId: string,
    fiat: AccountFiat,
    onlyIfUnset: boolean,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const current = this.#accounts.get(accountId);
    if (current === undefined) {
      return undefined;
    }
    if (onlyIfUnset && current.fiat !== null && current.fiat !== undefined) {
      return { account: current, wrote: false };
    }
    const updated: Account = { ...current, fiat };
    this.#accounts.set(accountId, updated);
    return { account: updated, wrote: true };
  }

  async updateAccount(account: Account): Promise<void> {
    if (account.linkingKey !== null) {
      const ownerId = this.#accountsByLinkingKey.get(account.linkingKey);
      if (ownerId !== undefined && ownerId !== account.id) {
        return;
      }
    }
    const viewKeyOwnerId = this.#accountsByViewKey.get(account.viewKey);
    if (viewKeyOwnerId !== undefined && viewKeyOwnerId !== account.id) {
      return;
    }
    const previous = this.#accounts.get(account.id);
    const { username: passedUsername, ...rest } = account;
    const keepStored =
      previous !== undefined &&
      ((previous.sparkPubkeyVerifiedAt !== null && previous.sparkPubkeyVerifiedAt !== undefined) ||
        (previous.username ?? '').trim() !== '');
    const username = keepStored ? previous.username : passedUsername;
    if (this.#usernameTaken(username, account.id)) {
      return;
    }
    if (account.isPlatform === true) {
      this.#clearPlatformExcept(account.id);
    }
    if (
      previous !== undefined &&
      previous.linkingKey !== null &&
      previous.linkingKey !== account.linkingKey
    ) {
      this.#accountsByLinkingKey.delete(previous.linkingKey);
    }
    if (previous !== undefined && previous.viewKey !== account.viewKey) {
      this.#accountsByViewKey.delete(previous.viewKey);
    }
    this.#accounts.set(account.id, {
      ...rest,
      ...(username === undefined ? {} : { username }),
      sessionRefused: previous?.sessionRefused === true,
      heartSats:
        account.heartSats === undefined
          ? (previous?.heartSats ?? 1)
          : parseHeartSats(account.heartSats),
      walletRequired: previous?.walletRequired === true,
      walletBackupSeenAt: previous?.walletBackupSeenAt ?? null,
      walletIntroSeen: previous?.walletIntroSeen === true || account.walletIntroSeen === true,
      hadExternalWallet: previous?.hadExternalWallet === true,
      locale: previous?.locale ?? null,
      fiat: previous?.fiat ?? null,
      sparkPubkey: previous?.sparkPubkey ?? null,
      sparkPubkeyVerifiedAt: previous?.sparkPubkeyVerifiedAt ?? null,
    });
    this.#accountsByViewKey.set(account.viewKey, account.id);
    if (account.linkingKey !== null) {
      this.#accountsByLinkingKey.set(account.linkingKey, account.id);
    }
  }

  async setUsername(accountId: string, username: string): Promise<SetUsernameResult> {
    const current = this.#accounts.get(accountId);
    if (current === undefined) {
      return { ok: false, reason: 'missing' };
    }
    if (typeof current.sparkPubkeyVerifiedAt === 'number') {
      return { ok: false, reason: 'frozen' };
    }
    return this.renameUsername(accountId, username);
  }

  async renameUsername(accountId: string, username: string): Promise<SetUsernameResult> {
    const current = this.#accounts.get(accountId);
    if (current === undefined) {
      return { ok: false, reason: 'missing' };
    }
    if (this.#usernameTaken(username, accountId)) {
      return { ok: false, reason: 'taken' };
    }
    const previous = current.username ?? null;
    this.#accounts.set(accountId, { ...current, username });
    return { ok: true, previous };
  }

  async claimProfileMessageId(
    accountId: string,
    expectedId: string | null,
    nextId: string,
  ): Promise<boolean> {
    const previous = this.#accounts.get(accountId);
    if (previous === undefined) {
      return false;
    }
    if ((previous.profileMessageId ?? null) === (expectedId ?? null)) {
      this.#accounts.set(accountId, { ...previous, profileMessageId: nextId });
      return true;
    }
    return false;
  }

  async deleteAccount(id: string): Promise<void> {
    const previous = this.#accounts.get(id);
    if (previous === undefined) {
      return;
    }
    this.#accounts.delete(id);
    this.#nostrKeys.delete(id);
    this.#walletCurrentSince.delete(id);
    this.#accountsByViewKey.delete(previous.viewKey);
    for (const box of this.#heldShareBoxes.values()) {
      if (box.accountId === id) {
        this.#heldShareBoxes.delete(box.id);
      } else if (box.ownerAccountId === id) {
        // As `ON DELETE SET NULL`: the box stays with its holder, without a label.
        box.ownerAccountId = null;
      }
    }
    if (previous.linkingKey !== null) {
      this.#accountsByLinkingKey.delete(previous.linkingKey);
    }
  }

  async getAccount(id: string): Promise<Account | undefined> {
    return this.#accounts.get(id);
  }

  /**
   * Accounts for `ids` from the in-memory map.
   *
   * @param ids - Account ids; duplicates and unknown ids are allowed.
   * @returns The known accounts, each once, in first-seen order.
   */
  async getAccounts(ids: readonly string[]): Promise<Account[]> {
    const found: Account[] = [];
    for (const id of new Set(ids)) {
      const account = this.#accounts.get(id);
      if (account !== undefined) {
        found.push(account);
      }
    }
    return found;
  }

  /**
   * Up to two stored account ids whose string form starts with `prefix`
   * (case-insensitive). Scans `#accounts` values only.
   *
   * @param prefix - Hex prefix; lowercased, not trimmed.
   * @returns At most two id strings in stored form.
   */
  async listIdsByPrefix(prefix: string): Promise<string[]> {
    const needle = prefix.toLowerCase();
    const ids: string[] = [];
    for (const account of this.#accounts.values()) {
      if (account.id.toLowerCase().startsWith(needle)) {
        ids.push(account.id);
        if (ids.length === 2) {
          break;
        }
      }
    }
    return ids;
  }

  async getAccountByViewKey(viewKey: string): Promise<Account | undefined> {
    const id = this.#accountsByViewKey.get(viewKey);
    return id === undefined ? undefined : this.#accounts.get(id);
  }

  #usernameTaken(username: string | null | undefined, accountId: string): boolean {
    if (username === null || username === undefined) {
      return false;
    }
    const needle = username.trim().toLowerCase();
    if (needle === '') {
      return false;
    }
    for (const other of this.#accounts.values()) {
      if (other.id === accountId || other.username === null || other.username === undefined) {
        continue;
      }
      if (other.username.trim().toLowerCase() === needle) {
        return true;
      }
    }
    return false;
  }

  async getAccountByUsername(username: string): Promise<Account | undefined> {
    const needle = username.trim().toLowerCase();
    if (needle === '') {
      return undefined;
    }
    for (const account of this.#accounts.values()) {
      if (account.username === null || account.username === undefined) {
        continue;
      }
      const other = account.username.trim().toLowerCase();
      if (other === '') {
        continue;
      }
      if (other === needle) {
        return account;
      }
    }
    return undefined;
  }

  async listAccountsByUsernamePrefix(
    prefix: string,
    limit: number,
  ): Promise<{ id: string; username: string; name: string }[]> {
    const rows: { key: string; id: string; username: string; name: string }[] = [];
    for (const account of this.#accounts.values()) {
      if (account.username === null || account.username === undefined) {
        continue;
      }
      if (account.username.trim() === '') {
        continue;
      }
      if (!mentionAccountMatches(account.username, account.name, prefix)) {
        continue;
      }
      const lowered = account.username.trim().toLowerCase();
      const trimmedName = (account.name ?? '').trim();
      rows.push({
        // NUL sorts before username characters so the id is the tie-break
        key: `${lowered}\u0000${account.id}`,
        id: account.id,
        username: account.username,
        name: trimmedName === '' ? account.username : trimmedName,
      });
    }
    rows.sort((a, b) => (a.key < b.key ? -1 : 1));
    return rows.slice(0, limit).map(({ id, username, name }) => ({ id, username, name }));
  }

  async getAccountByPubkey(pubkey: string): Promise<Account | undefined> {
    const needle = pubkey.trim().toLowerCase();
    if (needle === '') {
      return undefined;
    }
    for (const [accountId, record] of this.#nostrKeys) {
      if (record.pubkey.toLowerCase() === needle) {
        return this.#accounts.get(accountId);
      }
    }
    return undefined;
  }

  /**
   * Always `false`: KEK rotation runs only on a SQL boot, so a memory store
   * never holds a retired Nostr key.
   *
   * @param _pubkey - 64 hex Nostr public key (not consulted).
   * @returns `false`.
   */
  async isRetiredNostrPubkey(_pubkey: string): Promise<boolean> {
    return false;
  }

  async accountHasPasskey(accountId: string): Promise<boolean> {
    for (const credential of this.#passkeyCredentials.values()) {
      if (credential.accountId === accountId) {
        return true;
      }
    }
    return false;
  }

  async listAccounts(): Promise<Account[]> {
    return [...this.#accounts.values()].sort(compareAccountsForList);
  }

  async listPasskeyCredentials(): Promise<PasskeyCredential[]> {
    return [...this.#passkeyCredentials.values()].map((credential) => ({
      ...credential,
      publicKey: new Uint8Array(credential.publicKey),
    }));
  }

  async listSessions(): Promise<Session[]> {
    return [...this.#sessions.values()].map((session) => ({ ...session }));
  }

  async listPasskeyChallenges(): Promise<PasskeyChallenge[]> {
    return [...this.#passkeyChallenges.values()].map((challenge) => ({ ...challenge }));
  }

  async listNostrKeys(): Promise<NostrKeyListRow[]> {
    const rows: NostrKeyListRow[] = [];
    for (const account of this.#accounts.values()) {
      const stored = this.#nostrKeys.get(account.id);
      if (stored !== undefined) {
        rows.push({
          accountId: account.id,
          record: {
            ...stored,
            ciphertext: new Uint8Array(stored.ciphertext),
          },
          createdAt: null,
        });
        continue;
      }
      rows.push({
        accountId: account.id,
        record: {
          pubkey: null,
          ciphertext: new Uint8Array(),
          kekId: 1,
          custody: 'custodial',
        },
        createdAt: null,
      });
    }
    return rows;
  }

  async createSession(session: Session): Promise<void> {
    this.#evictExpiredSessions(session.createdAt);
    this.#sessions.set(session.token, session);
  }

  async tryCreateSession(session: Session, gate?: SessionGate): Promise<boolean> {
    const account = this.#accounts.get(session.accountId);
    if (account === undefined || account.sessionRefused === true) {
      return false;
    }
    if (gate !== undefined) {
      const credential = this.#passkeyCredentials.get(gate.passkeyCredentialId);
      if (credential === undefined || credential.accountId !== session.accountId) {
        return false;
      }
    }
    await this.createSession(session);
    return true;
  }

  async deleteAllSessions(): Promise<number> {
    const count = this.#sessions.size;
    this.#sessions.clear();
    return count;
  }

  async setSessionRefused(accountId: string, refused: boolean): Promise<Account | undefined> {
    const existing = this.#accounts.get(accountId);
    if (existing === undefined) {
      return undefined;
    }
    const updated = { ...existing, sessionRefused: refused };
    this.#accounts.set(accountId, updated);
    return updated;
  }

  async getSession(token: string): Promise<Session | undefined> {
    return this.#sessions.get(token);
  }

  async createPasskeyChallenge(challenge: PasskeyChallenge): Promise<void> {
    this.#evictExpiredPasskeyChallenges(challenge.createdAt);
    this.#passkeyChallenges.set(challenge.id, challenge);
  }

  async getPasskeyChallenge(id: string): Promise<PasskeyChallenge | undefined> {
    return this.#passkeyChallenges.get(id);
  }

  async updatePasskeyChallenge(challenge: PasskeyChallenge): Promise<boolean> {
    const current = this.#passkeyChallenges.get(challenge.id);
    if (current === undefined || current.consumed) {
      return false;
    }
    this.#passkeyChallenges.set(challenge.id, challenge);
    return true;
  }

  async createPasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    if (this.#passkeyCredentials.has(credential.credentialId)) {
      return false;
    }
    for (const stored of this.#passkeyCredentials.values()) {
      if (stored.accountId === credential.accountId) {
        return false;
      }
    }
    this.#passkeyCredentials.set(credential.credentialId, credential);
    return true;
  }

  async createFirstPasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    const account = this.#accounts.get(credential.accountId);
    if (account !== undefined && account.sessionRefused === true) {
      return false;
    }
    for (const stored of this.#passkeyCredentials.values()) {
      if (stored.accountId === credential.accountId) {
        return false;
      }
    }
    if (this.#passkeyCredentials.has(credential.credentialId)) {
      return false;
    }
    const current = this.#accounts.get(credential.accountId);
    if (current === undefined) {
      return false;
    }
    this.#passkeyCredentials.set(credential.credentialId, credential);
    this.#accounts.set(current.id, { ...current, walletRequired: true });
    return true;
  }

  async addSeedPasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    const account = this.#accounts.get(credential.accountId);
    if (
      account === undefined ||
      account.sessionRefused === true ||
      account.walletRequired === true
    ) {
      return false;
    }
    if (this.#passkeyCredentials.has(credential.credentialId)) {
      return false;
    }
    this.#passkeyCredentials.set(credential.credentialId, credential);
    this.#accounts.set(account.id, { ...account, walletRequired: true });
    return true;
  }

  async getPasskeyCredential(credentialId: string): Promise<PasskeyCredential | undefined> {
    return this.#passkeyCredentials.get(credentialId);
  }

  async getPasskeyCredentialForAccount(accountId: string): Promise<PasskeyCredential | undefined> {
    let newest: PasskeyCredential | undefined;
    for (const credential of this.#passkeyCredentials.values()) {
      if (credential.accountId !== accountId) {
        continue;
      }
      if (newest === undefined) {
        newest = credential;
        continue;
      }
      if (credential.createdAt > newest.createdAt) {
        newest = credential;
        continue;
      }
      if (
        credential.createdAt === newest.createdAt &&
        credential.credentialId > newest.credentialId
      ) {
        newest = credential;
      }
    }
    return newest;
  }

  async replacePasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    let current: PasskeyCredential | undefined;
    for (const stored of this.#passkeyCredentials.values()) {
      if (stored.accountId === credential.accountId) {
        current = stored;
        break;
      }
    }
    if (current === undefined) {
      return false;
    }
    const taken = this.#passkeyCredentials.get(credential.credentialId);
    if (taken !== undefined && taken.accountId !== credential.accountId) {
      return false;
    }
    this.#passkeyCredentials.delete(current.credentialId);
    this.#passkeyCredentials.set(credential.credentialId, credential);
    return true;
  }

  async updatePasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    const current = this.#passkeyCredentials.get(credential.credentialId);
    if (current === undefined) {
      return false;
    }
    const accepted =
      (credential.signCount === 0 && current.signCount === 0) ||
      credential.signCount > current.signCount;
    if (!accepted) {
      return false;
    }
    this.#passkeyCredentials.set(credential.credentialId, {
      ...current,
      signCount: credential.signCount,
    });
    return true;
  }

  async getNostrPublicKey(accountId: string): Promise<string | undefined> {
    return this.#nostrKeys.get(accountId)?.pubkey;
  }

  async getNostrSecret(accountId: string): Promise<Uint8Array | undefined> {
    const record = this.#nostrKeys.get(accountId);
    return record === undefined ? undefined : new Uint8Array(record.ciphertext);
  }

  async setNostrKeyIfAbsent(
    accountId: string,
    record: NostrKeyRecord,
  ): Promise<'inserted' | 'exists'> {
    if (this.#accounts.get(accountId) === undefined) {
      return 'exists';
    }
    if (this.#nostrKeys.has(accountId)) {
      return 'exists';
    }
    this.#nostrKeys.set(accountId, {
      ...record,
      ciphertext: new Uint8Array(record.ciphertext),
    });
    return 'inserted';
  }

  async listAccountIdsWithoutNostrKey(limit: number): Promise<string[]> {
    const ids = [...this.#accounts.values()]
      .filter((account) => !this.#nostrKeys.has(account.id))
      .sort(compareAccountsForList)
      .slice(0, limit)
      .map((account) => account.id);
    return ids;
  }

  /**
   * Account ids at the moderator rank or above.
   *
   * @returns Ids at the moderator rank or above from the in-memory map.
   */
  async listStaffAccountIds(): Promise<string[]> {
    const ids: string[] = [];
    for (const account of this.#accounts.values()) {
      if (roleAtLeast(account.role, 'moderator')) {
        ids.push(account.id);
      }
    }
    return ids;
  }

  // Every recovery method below reads and writes the maps in one synchronous
  // run (no await inside), so each one is atomic within the process.

  async getPendingRecovery(accountId: string, now: number): Promise<PendingRecovery | undefined> {
    const pending = this.#pendingRecoveries.get(accountId);
    return pending !== undefined && pendingRecoveryLive(pending, now) ? pending : undefined;
  }

  async getPendingRecoveryByNewSparkPubkey(
    sparkPubkey: string,
    now: number,
  ): Promise<PendingRecovery | undefined> {
    for (const pending of this.#pendingRecoveries.values()) {
      if (pending.newSparkPubkey === sparkPubkey && pendingRecoveryLive(pending, now)) {
        return pending;
      }
    }
    return undefined;
  }

  async getPendingRecoveryByCredentialId(
    credentialId: string,
    now: number,
  ): Promise<PendingRecovery | undefined> {
    for (const pending of this.#pendingRecoveries.values()) {
      if (pending.credentialId === credentialId && pendingRecoveryLive(pending, now)) {
        return pending;
      }
    }
    return undefined;
  }

  async startRecoveryChallenge(input: {
    accountId: string;
    oldSparkPubkey: string;
    challenge: PasskeyChallenge;
    now: number;
  }): Promise<RecoveryStartResult> {
    if (this.#verifiedHolder(input.accountId, input.oldSparkPubkey) === undefined) {
      return 'changed';
    }
    const pending = this.#pendingRecoveries.get(input.accountId);
    if (pending !== undefined && pending.forwardedAt !== null) {
      return 'forwarded';
    }
    this.#pendingRecoveries.delete(input.accountId);
    this.#consumeRecoveryChallenges(input.accountId);
    this.#evictExpiredPasskeyChallenges(input.now);
    this.#passkeyChallenges.set(input.challenge.id, input.challenge);
    return 'started';
  }

  async storePendingRecovery(input: {
    challengeId: string;
    pending: PendingRecovery;
    now: number;
  }): Promise<RecoveryStoreResult> {
    const { pending, now } = input;
    if (this.#verifiedHolder(pending.accountId, pending.oldSparkPubkey) === undefined) {
      return 'changed';
    }
    const challenge = this.#passkeyChallenges.get(input.challengeId);
    if (
      challenge === undefined ||
      challenge.type !== 'recovery' ||
      challenge.accountId !== pending.accountId ||
      now - challenge.createdAt > CHALLENGE_TTL_MS
    ) {
      return 'challenge';
    }
    for (const [accountId, stored] of this.#pendingRecoveries) {
      if (!pendingRecoveryLive(stored, now)) {
        this.#pendingRecoveries.delete(accountId);
      }
    }
    const existing = this.#pendingRecoveries.get(pending.accountId);
    if (challenge.consumed) {
      return existing !== undefined &&
        existing.credentialId === pending.credentialId &&
        existing.newSparkPubkey === pending.newSparkPubkey
        ? 'same'
        : 'challenge';
    }
    if (existing !== undefined) {
      return 'pending';
    }
    if (this.#recoveryKeyInUse(pending.newSparkPubkey)) {
      return 'key';
    }
    if (this.#recoveryCredentialInUse(pending.credentialId)) {
      return 'credential';
    }
    this.#passkeyChallenges.set(challenge.id, { ...challenge, consumed: true });
    this.#pendingRecoveries.set(pending.accountId, { ...pending, forwardedAt: null });
    return 'stored';
  }

  async markRecoveryForwarded(input: {
    newSparkPubkey: string;
    oldSparkPubkey: string;
    username: string;
    now: number;
  }): Promise<PendingRecovery | undefined> {
    const pending = [...this.#pendingRecoveries.values()].find(
      (stored) => stored.newSparkPubkey === input.newSparkPubkey,
    );
    if (
      pending === undefined ||
      pending.forwardedAt !== null ||
      !pendingRecoveryLive(pending, input.now) ||
      pending.oldSparkPubkey !== input.oldSparkPubkey
    ) {
      return undefined;
    }
    const account = this.#verifiedHolder(pending.accountId, input.oldSparkPubkey);
    if (account?.username?.trim().toLowerCase() !== input.username) {
      return undefined;
    }
    const forwarded: PendingRecovery = { ...pending, forwardedAt: input.now };
    this.#pendingRecoveries.set(pending.accountId, forwarded);
    return forwarded;
  }

  async commitRecovery(input: {
    accountId: string;
    newSparkPubkey: string;
    now: number;
  }): Promise<RecoveryCommitResult> {
    const account = this.#accounts.get(input.accountId);
    const pending = this.#pendingRecoveries.get(input.accountId);
    if (
      account === undefined ||
      pending === undefined ||
      pending.newSparkPubkey !== input.newSparkPubkey ||
      pending.forwardedAt === null
    ) {
      return 'gone';
    }
    if (
      account.sparkPubkey !== pending.oldSparkPubkey ||
      typeof account.sparkPubkeyVerifiedAt !== 'number'
    ) {
      this.#pendingRecoveries.delete(input.accountId);
      return 'changed';
    }
    // Same refusals, before any write, as the Postgres unique index on verified
    // wallet keys and the passkey_credential primary key.
    for (const other of this.#accounts.values()) {
      if (
        other.id !== input.accountId &&
        other.sparkPubkey === pending.newSparkPubkey &&
        typeof other.sparkPubkeyVerifiedAt === 'number'
      ) {
        throw new Error('spark_pubkey is the verified wallet key of another account');
      }
    }
    const taken = this.#passkeyCredentials.get(pending.credentialId);
    if (taken !== undefined && taken.accountId !== input.accountId) {
      throw new Error('credential_id is a passkey of another account');
    }
    this.#previousWallets.set(`${input.accountId}:${pending.oldSparkPubkey}`, {
      accountId: input.accountId,
      sparkPubkey: pending.oldSparkPubkey,
      sparkAddress: encodeSparkAddress(pending.oldSparkPubkey),
      replacedAt: input.now,
    });
    for (const [credentialId, credential] of this.#passkeyCredentials) {
      if (credential.accountId === input.accountId) {
        this.#passkeyCredentials.delete(credentialId);
      }
    }
    this.#passkeyCredentials.set(pending.credentialId, {
      credentialId: pending.credentialId,
      publicKey: pending.publicKey,
      signCount: pending.signCount,
      accountId: input.accountId,
      createdAt: input.now,
    });
    for (const [token, session] of this.#sessions) {
      if (session.accountId === input.accountId) {
        this.#sessions.delete(token);
      }
    }
    this.#pushStore?.removeAccountSubscriptions(input.accountId);
    this.#accounts.set(input.accountId, {
      ...account,
      sparkPubkey: pending.newSparkPubkey,
      walletRequired: true,
    });
    this.#walletCurrentSince.set(input.accountId, input.now);
    this.#consumeRecoveryChallenges(input.accountId);
    this.#pendingRecoveries.delete(input.accountId);
    return 'committed';
  }

  async dropPendingRecovery(input: {
    accountId: string;
    newSparkPubkey: string;
  }): Promise<boolean> {
    const pending = this.#pendingRecoveries.get(input.accountId);
    if (pending === undefined || pending.newSparkPubkey !== input.newSparkPubkey) {
      return false;
    }
    this.#pendingRecoveries.delete(input.accountId);
    return true;
  }

  async getPreviousWalletBySparkPubkey(sparkPubkey: string): Promise<PreviousWallet | undefined> {
    let newest: PreviousWallet | undefined;
    for (const wallet of this.#previousWallets.values()) {
      if (wallet.sparkPubkey !== sparkPubkey) {
        continue;
      }
      if (
        newest === undefined ||
        wallet.replacedAt > newest.replacedAt ||
        (wallet.replacedAt === newest.replacedAt && wallet.accountId > newest.accountId)
      ) {
        newest = wallet;
      }
    }
    return newest;
  }

  async listPreviousWallets(accountId: string): Promise<PreviousWallet[]> {
    return [...this.#previousWallets.values()]
      .filter((wallet) => wallet.accountId === accountId)
      .sort((a, b) => {
        if (a.replacedAt !== b.replacedAt) {
          return b.replacedAt - a.replacedAt;
        }
        return a.sparkPubkey < b.sparkPubkey ? -1 : 1;
      });
  }

  async dropPreviousWallet(accountId: string, sparkPubkey: string): Promise<boolean> {
    const key = `${accountId}:${sparkPubkey}`;
    if (!this.#previousWallets.delete(key)) {
      return false;
    }
    this.#recoveryShares.delete(key);
    return true;
  }

  async putRecoveryShare(input: {
    accountId: string;
    sparkPubkey: string;
    ciphertext: Uint8Array;
    now: number;
  }): Promise<RecoveryShareResult> {
    const account = this.#accounts.get(input.accountId);
    if (
      account === undefined ||
      account.sparkPubkey !== input.sparkPubkey ||
      typeof account.sparkPubkeyVerifiedAt !== 'number'
    ) {
      return 'changed';
    }
    const key = `${input.accountId}:${input.sparkPubkey}`;
    const existed = this.#recoveryShares.has(key);
    this.#recoveryShares.set(key, { ciphertext: input.ciphertext, storedAt: input.now });
    return existed ? 'replaced' : 'stored';
  }

  async hasRecoveryShareForVerifiedWallet(accountId: string): Promise<boolean> {
    const account = this.#accounts.get(accountId);
    if (
      account === undefined ||
      typeof account.sparkPubkey !== 'string' ||
      typeof account.sparkPubkeyVerifiedAt !== 'number'
    ) {
      return false;
    }
    return this.#recoveryShares.has(`${accountId}:${account.sparkPubkey}`);
  }

  async listHeldShareBoxes(accountId: string): Promise<HeldShareBox[]> {
    return [...this.#heldShareBoxes.values()]
      .filter((box) => box.accountId === accountId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((box) => ({
        id: box.id,
        ciphertext: box.ciphertext.slice(),
        ownerAccountId: box.ownerAccountId,
        createdAt: box.createdAt,
        updatedAt: box.updatedAt,
      }));
  }

  async putHeldShareBox(input: {
    accountId: string;
    id: string;
    ciphertext: Uint8Array;
    now: number;
    limit: number;
    ownerAccountId?: string;
  }): Promise<HeldShareBoxPutResult> {
    const existing = this.#heldShareBoxes.get(input.id);
    if (existing !== undefined && existing.accountId !== input.accountId) {
      return 'taken';
    }
    if (input.ownerAccountId !== undefined && !this.#accounts.has(input.ownerAccountId)) {
      return 'unknown_owner';
    }
    if (existing === undefined) {
      let count = 0;
      for (const box of this.#heldShareBoxes.values()) {
        if (box.accountId === input.accountId) {
          count += 1;
        }
      }
      if (count >= input.limit) {
        return 'full';
      }
    }
    this.#heldShareBoxes.set(input.id, {
      id: input.id,
      accountId: input.accountId,
      ciphertext: input.ciphertext.slice(),
      ownerAccountId: input.ownerAccountId ?? existing?.ownerAccountId ?? null,
      createdAt: existing?.createdAt ?? input.now,
      updatedAt: input.now,
    });
    return existing === undefined ? 'created' : 'replaced';
  }

  async labelHeldShareBox(input: {
    accountId: string;
    id: string;
    ownerAccountId: string;
  }): Promise<HeldShareBoxLabelResult> {
    const box = this.#heldShareBoxes.get(input.id);
    if (box === undefined || box.accountId !== input.accountId) {
      return 'missing';
    }
    if (!this.#accounts.has(input.ownerAccountId)) {
      return 'unknown_owner';
    }
    if (box.ownerAccountId === input.ownerAccountId) {
      return 'same';
    }
    if (box.ownerAccountId !== null) {
      return 'labeled_other';
    }
    box.ownerAccountId = input.ownerAccountId;
    return 'labeled';
  }

  async listHeldShareBoxLinks(accountId: string): Promise<HeldShareBoxLinks> {
    const links = [...this.#heldShareBoxes.values()]
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((box) => ({
        id: box.id,
        holderAccountId: box.accountId,
        ownerAccountId: box.ownerAccountId,
        createdAt: box.createdAt,
      }));
    return {
      holds: links.filter((link) => link.holderAccountId === accountId),
      heldBy: links.filter((link) => link.ownerAccountId === accountId),
      unlabeledElsewhere: links.filter(
        (link) => link.ownerAccountId === null && link.holderAccountId !== accountId,
      ).length,
    };
  }

  async deleteHeldShareBox(accountId: string, id: string): Promise<void> {
    if (this.#heldShareBoxes.get(id)?.accountId === accountId) {
      this.#heldShareBoxes.delete(id);
    }
  }

  /** The account when it holds `sparkPubkey` as its verified wallet key and is not session-refused. */
  #verifiedHolder(accountId: string, sparkPubkey: string): Account | undefined {
    const account = this.#accounts.get(accountId);
    return account !== undefined &&
      account.sparkPubkey === sparkPubkey &&
      typeof account.sparkPubkeyVerifiedAt === 'number' &&
      account.sessionRefused !== true
      ? account
      : undefined;
  }

  /** Mark every open `recovery` challenge of the account consumed. */
  #consumeRecoveryChallenges(accountId: string): void {
    for (const [id, challenge] of this.#passkeyChallenges) {
      if (
        challenge.type === 'recovery' &&
        challenge.accountId === accountId &&
        !challenge.consumed
      ) {
        this.#passkeyChallenges.set(id, { ...challenge, consumed: true });
      }
    }
  }

  /** Whether an account, a previous wallet, or a pending recovery already holds this key. */
  #recoveryKeyInUse(sparkPubkey: string): boolean {
    for (const account of this.#accounts.values()) {
      if (account.sparkPubkey === sparkPubkey) {
        return true;
      }
    }
    for (const wallet of this.#previousWallets.values()) {
      if (wallet.sparkPubkey === sparkPubkey) {
        return true;
      }
    }
    for (const pending of this.#pendingRecoveries.values()) {
      if (pending.newSparkPubkey === sparkPubkey) {
        return true;
      }
    }
    return false;
  }

  /** Whether a stored credential or a pending recovery already holds this credential id. */
  #recoveryCredentialInUse(credentialId: string): boolean {
    if (this.#passkeyCredentials.has(credentialId)) {
      return true;
    }
    for (const pending of this.#pendingRecoveries.values()) {
      if (pending.credentialId === credentialId) {
        return true;
      }
    }
    return false;
  }

  /** Drop passkey challenges older than the TTL. */
  #evictExpiredPasskeyChallenges(now: number): void {
    for (const [id, challenge] of this.#passkeyChallenges) {
      if (now - challenge.createdAt > CHALLENGE_TTL_MS) {
        this.#passkeyChallenges.delete(id);
      }
    }
  }

  /** Ensure at most one `isPlatform` account remains. */
  #clearPlatformExcept(accountId: string): void {
    for (const other of this.#accounts.values()) {
      if (other.id !== accountId && other.isPlatform === true) {
        other.isPlatform = false;
      }
    }
  }

  /** Drop sessions older than the session TTL. */
  #evictExpiredSessions(now: number): void {
    for (const [token, session] of this.#sessions) {
      if (now - session.createdAt > SESSION_TTL_MS) {
        this.#sessions.delete(token);
      }
    }
  }
}

/**
 * Whether a pending recovery still counts: forwarded, or stored no more than
 * `CHALLENGE_TTL_MS` before `now`.
 */
function pendingRecoveryLive(pending: PendingRecovery, now: number): boolean {
  return pending.forwardedAt !== null || now - pending.createdAt <= CHALLENGE_TTL_MS;
}

/** In-memory passkey renew row, including acknowledgement. */
interface StoredPasskeyRenewAttempt {
  id: string;
  accountId: string;
  createdAt: number;
  stage: PasskeyRenewStage;
  outcome: PasskeyRenewOutcome;
  errorName: string | null;
  errorCode: string | null;
  httpStatus: number | null;
  message: string | null;
  userAgent: string | null;
  authenticatorAttachment: 'platform' | 'cross-platform' | null;
  transports: string | null;
  aaguid: string | null;
  prfEnabled: boolean | null;
  prfPresent: boolean | null;
  extensions: string | null;
  authenticatorFlags: number | null;
  publicKeyAlgorithm: number | null;
  residentKey: boolean | null;
  hmacSecret: boolean | null;
  credProtect: string | null;
  clientCapabilities: string | null;
  acknowledgedAt: number | null;
}

/**
 * Sort key for {@link AuthStore.listAccounts}: oldest `createdAt` first, then `id`.
 *
 * @param a - Left account.
 * @param b - Right account.
 * @returns Negative if `a` comes first, positive if `b` comes first, else 0.
 */
export function compareAccountsForList(a: Account, b: Account): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt - b.createdAt;
  }
  if (a.id < b.id) {
    return -1;
  }
  if (a.id > b.id) {
    return 1;
  }
  return 0;
}
