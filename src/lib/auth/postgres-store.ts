import type { MergeDb, MergeTx } from '@/lib/account-merge';
import {
  redactPasskeyRenewField,
  sanitizePasskeyRenewDebug,
} from '@/lib/auth/passkey-renew-report';
import { ROLE_ORDER } from '@/lib/auth/roles';
import { AUTH_SCHEMA_SQL } from '@/lib/auth/schema';
import { CHALLENGE_TTL_MS, SESSION_TTL_MS } from '@/lib/config';
import { isUniqueViolation, type SqlClient } from '@/lib/auth/sql';
import {
  parseAmountUnit,
  parseHeartSats,
  parseStoredFiat,
  parseStoredLocale,
  type Account,
  type AccountFiat,
  type AccountLocale,
  type AccountRole,
  type AuthStore,
  type HeldShareBox,
  type HeldShareBoxLabelResult,
  type HeldShareBoxLink,
  type HeldShareBoxLinks,
  type HeldShareBoxPutResult,
  type NostrKeyListRow,
  type NostrKeyRecord,
  type PasskeyChallenge,
  type PasskeyChallengeType,
  type PasskeyCredential,
  type PasskeyRenewAttemptInput,
  type PendingRecovery,
  type PreviousWallet,
  type RecoveryCommitResult,
  type RecoveryShareResult,
  type RecoveryStartResult,
  type RecoveryStoreResult,
  type Session,
  type SetUsernameResult,
} from '@/lib/auth/store';
import { logEvent } from '@/lib/log';
import { parseNotificationLevel } from '@/lib/notification';
import { postgresTextArrayLiteral } from '@/lib/postgres-text-array';
import { encodeSparkAddress } from '@/lib/spark-address';

/** Row shape of `account`. */
interface AccountRow {
  id: string;
  linking_key: string | null;
  role: string;
  name: string | null;
  location: string | null;
  forum_laws_dismissed: boolean;
  wallet_intro_seen?: boolean | null;
  had_external_wallet?: boolean | null;
  view_key: string | null;
  created_at: Date | string;
  rules_agreed_at: Date | string | null;
  is_platform?: boolean | null;
  name_skipped_at?: Date | string | null;
  lightning_address_skipped_at?: Date | string | null;
  profile_message_id?: string | null;
  notification_level?: string | null;
  username?: string | null;
  session_refused?: boolean | null;
  nostr_kek_id?: number | null;
  nostr_key_custody?: string | null;
  nostr_key_created_at?: Date | string | null;
  wallet_required?: boolean | null;
  wallet_backup_seen_at?: Date | string | null;
  amount_unit?: string | null;
  locale?: string | null;
  fiat?: string | null;
  spark_pubkey?: string | null;
  spark_pubkey_verified_at?: Date | string | null;
  notify_hearts?: boolean | null;
  heart_sats?: number | string | null;
}

const ACCOUNT_SELECT_COLUMNS = `id, linking_key, role, name, forum_laws_dismissed, view_key, created_at, rules_agreed_at, is_platform, name_skipped_at, lightning_address_skipped_at, profile_message_id, location, notification_level, username, session_refused, nostr_kek_id, nostr_key_custody, nostr_key_created_at, wallet_required, wallet_backup_seen_at, amount_unit, locale, fiat, spark_pubkey, spark_pubkey_verified_at, notify_hearts, heart_sats, wallet_intro_seen, (lightning_address IS NOT NULL AND btrim(lightning_address) <> '') AS had_external_wallet`;

/** Escape `\`, `%`, and `_` so they are LIKE literals. Does not append `%`. */
function mentionLikePattern(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Row shape of `auth_session`. */
interface SessionRow {
  token: string;
  account_id: string;
  created_at: Date | string;
}

/** Row shape of `passkey_challenge`. */
interface PasskeyChallengeRow {
  id: string;
  type: string;
  challenge: string;
  account_id: string | null;
  consumed: boolean;
  created_at: Date | string;
  requested_name?: string | null;
}

/** Row shape of `passkey_credential`. */
interface PasskeyCredentialRow {
  credential_id: string;
  public_key: Uint8Array;
  sign_count: number;
  account_id: string;
  created_at: Date | string;
}

/** Row shape of `pending_recovery`. */
interface PendingRecoveryRow {
  account_id: string;
  old_spark_pubkey: string;
  new_spark_pubkey: string;
  credential_id: string;
  public_key: Uint8Array;
  sign_count: number;
  created_at: Date | string;
  forwarded_at: Date | string | null;
}

/** Row shape of `previous_wallet`. */
interface PreviousWalletRow {
  account_id: string;
  spark_pubkey: string;
  spark_address: string;
  replaced_at: Date | string;
}

/** Row shape of `held_share_box` without `account_id`. */
interface HeldShareBoxRow {
  id: string;
  ciphertext: Uint8Array;
  owner_account_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/**
 * Row shape of the operator read of `held_share_box`, without `ciphertext`:
 * the box columns (all NULL on the one row of an account without boxes) and
 * the count of other holders' unlabeled boxes, the same on every row.
 */
interface HeldShareBoxLinkRow {
  id: string | null;
  account_id: string | null;
  owner_account_id: string | null;
  created_at: Date | string | null;
  boxes: number | string;
}

/** The account row a social recovery step locks first. */
interface LockedRecoveryAccountRow {
  id: string;
  username: string | null;
  spark_pubkey: string | null;
  spark_address: string | null;
  spark_pubkey_verified_at: Date | string | null;
  session_refused: boolean | null;
}

const PENDING_RECOVERY_COLUMNS =
  'account_id, old_spark_pubkey, new_spark_pubkey, credential_id, public_key, sign_count, created_at, forwarded_at';

const PREVIOUS_WALLET_COLUMNS = 'account_id, spark_pubkey, spark_address, replaced_at';

/**
 * Apply {@link AUTH_SCHEMA_SQL} in order. Idempotent.
 *
 * @param sql - Parameter-bound SQL client.
 */
export async function migrateAuthSchema(sql: SqlClient): Promise<void> {
  for (const statement of AUTH_SCHEMA_SQL) {
    await sql.execute(statement);
  }
}

/**
 * Store the Spark address of every account that has a wallet key.
 *
 * Encodes each stored `spark_pubkey` with {@link encodeSparkAddress} and
 * writes `spark_address` where it is missing or differs. The UPDATE also
 * matches the key that was read, so a key claimed in the meantime keeps the
 * address its claim wrote. A second run writes nothing.
 *
 * @param sql - Parameter-bound SQL client (auth schema already migrated).
 * @returns The number of accounts updated.
 */
export async function backfillSparkAddresses(sql: SqlClient): Promise<number> {
  const rows = await sql.query<{ id: string; spark_pubkey: string; spark_address: string | null }>(
    `SELECT id, spark_pubkey, spark_address FROM account WHERE spark_pubkey IS NOT NULL`,
  );
  let count = 0;
  for (const row of rows) {
    const address = encodeSparkAddress(row.spark_pubkey);
    if (row.spark_address === address) {
      continue;
    }
    const updated = await sql.query<{ id: string }>(
      `UPDATE account SET spark_address = $3 WHERE id = $1 AND spark_pubkey = $2 RETURNING id`,
      [row.id, row.spark_pubkey, address],
    );
    count += updated.length;
  }
  logEvent('account.spark_address.backfill', { count });
  return count;
}

/**
 * Durable {@link AuthStore} backed by Postgres. Same eviction-on-write
 * semantics as {@link InMemoryAuthStore}.
 */
export class PostgresAuthStore implements AuthStore {
  readonly #sql: SqlClient;
  readonly #transactions: MergeDb | undefined;

  /**
   * @param sql - Parameter-bound SQL client (already migrated).
   * @param transactions - Transaction port for the social recovery steps. Boot
   *   passes it. Without it those steps throw instead of running unlocked.
   */
  constructor(sql: SqlClient, transactions?: MergeDb) {
    this.#sql = sql;
    this.#transactions = transactions;
  }

  async createAccount(account: Account): Promise<void> {
    try {
      if (account.isPlatform === true) {
        await this.#sql.execute(
          `UPDATE account SET is_platform = false WHERE is_platform AND id <> $1`,
          [account.id],
        );
      }
      await this.#sql.execute(
        `INSERT INTO account (id, linking_key, role, name, forum_laws_dismissed, created_at, view_key, rules_agreed_at, is_platform, name_skipped_at, lightning_address_skipped_at, profile_message_id, location, notification_level, username, session_refused, wallet_required, wallet_backup_seen_at, amount_unit, notify_hearts, heart_sats, wallet_intro_seen)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000.0), $7, to_timestamp($8::double precision / 1000.0), $9, to_timestamp($10::double precision / 1000.0), to_timestamp($11::double precision / 1000.0), $12, $13, $14, $15, $16, $17, to_timestamp($18::double precision / 1000.0), $19, $20, $21, $22)
         ON CONFLICT (linking_key) DO NOTHING`,
        [
          account.id,
          account.linkingKey,
          account.role,
          account.name,
          account.forumLawsDismissed,
          account.createdAt,
          account.viewKey,
          account.rulesAgreedAt,
          account.isPlatform === true,
          account.nameSkippedAt ?? null,
          account.lightningAddressSkippedAt ?? null,
          account.profileMessageId ?? null,
          account.location,
          account.notificationLevel ?? 'all',
          account.username ?? null,
          account.sessionRefused === true,
          account.walletRequired === true,
          account.walletBackupSeenAt ?? null,
          account.amountUnit ?? 'btc',
          account.notifyHearts !== false,
          parseHeartSats(account.heartSats),
          account.walletIntroSeen === true,
        ],
      );
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return;
      }
      throw error;
    }
  }

  async markWalletBackupSeen(
    accountId: string,
    now: number,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const written = await this.#sql.query<AccountRow>(
      `UPDATE account
       SET wallet_backup_seen_at = to_timestamp($2::double precision / 1000.0)
       WHERE id = $1 AND wallet_backup_seen_at IS NULL
       RETURNING ${ACCOUNT_SELECT_COLUMNS}`,
      [accountId, now],
    );
    const wroteRow = written[0];
    if (wroteRow !== undefined) {
      const account = mapAccount(wroteRow);
      return account === undefined ? undefined : { account, wrote: true };
    }
    const existing = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM account WHERE id = $1`,
      [accountId],
    );
    const row = existing[0];
    if (row === undefined) {
      return undefined;
    }
    const account = mapAccount(row);
    return account === undefined ? undefined : { account, wrote: false };
  }

  async claimSparkPubkey(
    accountId: string,
    sparkPubkey: string,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const written = await this.#sql.query<AccountRow>(
      `UPDATE account SET spark_pubkey = $2, spark_address = $3 WHERE id = $1 AND spark_pubkey_verified_at IS NULL
  AND wallet_required IS TRUE AND username IS NOT NULL AND trim(username) <> '' RETURNING ${ACCOUNT_SELECT_COLUMNS}`,
      [accountId, sparkPubkey, encodeSparkAddress(sparkPubkey)],
    );
    const wroteRow = written[0];
    if (wroteRow !== undefined) {
      const account = mapAccount(wroteRow);
      return account === undefined ? undefined : { account, wrote: true };
    }
    const existing = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM account WHERE id = $1`,
      [accountId],
    );
    const row = existing[0];
    if (row === undefined) {
      return undefined;
    }
    const account = mapAccount(row);
    return account === undefined ? undefined : { account, wrote: false };
  }

  async markSparkPubkeyVerified(
    accountId: string,
    sparkPubkey: string,
    username: string,
    now: number,
  ): Promise<boolean> {
    try {
      const rows = await this.#sql.query<{ id: string }>(
        `UPDATE account SET spark_pubkey_verified_at = to_timestamp($4::double precision / 1000.0),
  spark_pubkey_current_since = to_timestamp($4::double precision / 1000.0)
  WHERE id = $1 AND spark_pubkey = $2 AND spark_pubkey_verified_at IS NULL AND lower(trim(username)) = $3 RETURNING id`,
        [accountId, sparkPubkey, username, now],
      );
      return rows.length > 0;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  async getAccountByVerifiedSparkPubkey(sparkPubkey: string): Promise<Account | undefined> {
    const rows = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM account WHERE spark_pubkey = $1 AND spark_pubkey_verified_at IS NOT NULL`,
      [sparkPubkey],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapAccount(row);
  }

  async isSparkPubkeyClaimed(sparkPubkey: string): Promise<boolean> {
    const rows = await this.#sql.query<{ one: number }>(
      `SELECT 1 AS one FROM account WHERE spark_pubkey = $1 LIMIT 1`,
      [sparkPubkey],
    );
    return rows[0] !== undefined;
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
    await this.#sql.execute(
      `INSERT INTO passkey_renew_attempt (
         id, account_id, created_at, stage, outcome,
         error_name, error_code, http_status, message, user_agent,
         authenticator_attachment, transports, aaguid, prf_enabled, prf_present, extensions,
         authenticator_flags, public_key_algorithm, resident_key, hmac_secret,
         cred_protect, client_capabilities
       ) VALUES (
         $1, $2, to_timestamp($3::double precision / 1000.0), $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15, $16,
         $17, $18, $19, $20, $21, $22
       )`,
      [
        input.id,
        input.accountId,
        input.createdAt,
        input.stage,
        input.outcome,
        redactPasskeyRenewField(input.errorName, 80),
        redactPasskeyRenewField(input.errorCode, 80),
        input.httpStatus,
        redactPasskeyRenewField(input.message, 500),
        redactPasskeyRenewField(input.userAgent, 300),
        debug.authenticatorAttachment,
        debug.transports,
        debug.aaguid,
        debug.prfEnabled,
        debug.prfPresent,
        debug.extensions,
        debug.authenticatorFlags,
        debug.publicKeyAlgorithm,
        debug.residentKey,
        debug.hmacSecret,
        debug.credProtect,
        debug.clientCapabilities,
      ],
    );
  }

  async acknowledgePasskeyRenewFailures(accountId: string, now: number): Promise<void> {
    await this.#sql.execute(
      `UPDATE passkey_renew_attempt
       SET acknowledged_at = to_timestamp($2::double precision / 1000.0)
       WHERE account_id = $1 AND outcome = 'failed' AND acknowledged_at IS NULL`,
      [accountId, now],
    );
  }

  async hasUnacknowledgedPasskeyRenewFailure(accountId: string): Promise<boolean> {
    const rows = await this.#sql.query<{ exists: number }>(
      `SELECT 1 AS exists
       FROM passkey_renew_attempt
       WHERE account_id = $1 AND outcome = 'failed' AND acknowledged_at IS NULL
       LIMIT 1`,
      [accountId],
    );
    return rows[0] !== undefined;
  }

  async hasAcknowledgedPasskeyRenewFailure(accountId: string): Promise<boolean> {
    const rows = await this.#sql.query<{ exists: number }>(
      `SELECT 1 AS exists
       FROM passkey_renew_attempt
       WHERE account_id = $1 AND outcome = 'failed' AND acknowledged_at IS NOT NULL
       LIMIT 1`,
      [accountId],
    );
    return rows[0] !== undefined;
  }

  async deleteFailedPasskeyRenewAttempts(accountId: string): Promise<number> {
    const rows = await this.#sql.query<{ id: string }>(
      `DELETE FROM passkey_renew_attempt
       WHERE account_id = $1 AND outcome = 'failed'
       RETURNING id`,
      [accountId],
    );
    return rows.length;
  }

  async latestUnacknowledgedPasskeyRenewErrorName(accountId: string): Promise<string | null> {
    const rows = await this.#sql.query<{ error_name: string | null }>(
      `SELECT error_name
       FROM passkey_renew_attempt
       WHERE account_id = $1 AND outcome = 'failed' AND acknowledged_at IS NULL
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [accountId],
    );
    return rows[0]?.error_name ?? null;
  }

  async setAccountLocale(
    accountId: string,
    locale: AccountLocale,
    onlyIfUnset: boolean,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const written = await this.#sql.query<AccountRow>(
      onlyIfUnset
        ? `UPDATE account SET locale = $2 WHERE id = $1 AND locale IS NULL RETURNING ${ACCOUNT_SELECT_COLUMNS}`
        : `UPDATE account SET locale = $2 WHERE id = $1 RETURNING ${ACCOUNT_SELECT_COLUMNS}`,
      [accountId, locale],
    );
    const wroteRow = written[0];
    if (wroteRow !== undefined) {
      const account = mapAccount(wroteRow);
      return account === undefined ? undefined : { account, wrote: true };
    }
    const existing = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM account WHERE id = $1`,
      [accountId],
    );
    const row = existing[0];
    if (row === undefined) {
      return undefined;
    }
    const account = mapAccount(row);
    return account === undefined ? undefined : { account, wrote: false };
  }

  async setAccountFiat(
    accountId: string,
    fiat: AccountFiat,
    onlyIfUnset: boolean,
  ): Promise<{ account: Account; wrote: boolean } | undefined> {
    const written = await this.#sql.query<AccountRow>(
      onlyIfUnset
        ? `UPDATE account SET fiat = $2 WHERE id = $1 AND fiat IS NULL RETURNING ${ACCOUNT_SELECT_COLUMNS}`
        : `UPDATE account SET fiat = $2 WHERE id = $1 RETURNING ${ACCOUNT_SELECT_COLUMNS}`,
      [accountId, fiat],
    );
    const wroteRow = written[0];
    if (wroteRow !== undefined) {
      const account = mapAccount(wroteRow);
      return account === undefined ? undefined : { account, wrote: true };
    }
    const existing = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM account WHERE id = $1`,
      [accountId],
    );
    const row = existing[0];
    if (row === undefined) {
      return undefined;
    }
    const account = mapAccount(row);
    return account === undefined ? undefined : { account, wrote: false };
  }

  async updateAccount(account: Account): Promise<void> {
    try {
      if (account.isPlatform === true) {
        await this.#sql.execute(
          `UPDATE account SET is_platform = false WHERE is_platform AND id <> $1`,
          [account.id],
        );
      }
      await this.#sql.execute(
        `UPDATE account
         SET linking_key = $2, role = $3, name = $4,
             forum_laws_dismissed = $5,
             created_at = to_timestamp($6::double precision / 1000.0), view_key = $7,
             rules_agreed_at = to_timestamp($8::double precision / 1000.0),
             is_platform = $9,
             name_skipped_at = to_timestamp($10::double precision / 1000.0),
             lightning_address_skipped_at = to_timestamp($11::double precision / 1000.0),
             profile_message_id = $12,
             location = $13,
             notification_level = $14,
             username = CASE WHEN spark_pubkey_verified_at IS NULL AND trim(coalesce(username, '')) = '' THEN $15 ELSE username END,
             amount_unit = $16,
             notify_hearts = $17,
             heart_sats = COALESCE($18, heart_sats),
             wallet_intro_seen = wallet_intro_seen OR $19
         WHERE id = $1
           AND (
             $2::text IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM account other
               WHERE other.linking_key = $2 AND other.id <> $1
             )
           )`,
        [
          account.id,
          account.linkingKey,
          account.role,
          account.name,
          account.forumLawsDismissed,
          account.createdAt,
          account.viewKey,
          account.rulesAgreedAt,
          account.isPlatform === true,
          account.nameSkippedAt ?? null,
          account.lightningAddressSkippedAt ?? null,
          account.profileMessageId ?? null,
          account.location,
          account.notificationLevel ?? 'all',
          account.username ?? null,
          account.amountUnit ?? 'btc',
          account.notifyHearts !== false,
          account.heartSats === undefined ? null : parseHeartSats(account.heartSats),
          account.walletIntroSeen === true,
        ],
      );
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return;
      }
      throw error;
    }
  }

  async setUsername(accountId: string, username: string): Promise<SetUsernameResult> {
    try {
      const rows = await this.#sql.query<{ previous: string | null }>(
        `UPDATE account AS a SET username = $2
           FROM (SELECT id, username AS previous FROM account WHERE id = $1 FOR UPDATE) AS before
          WHERE a.id = before.id AND a.spark_pubkey_verified_at IS NULL
          RETURNING before.previous`,
        [accountId, username],
      );
      const row = rows[0];
      if (row !== undefined) {
        return { ok: true, previous: row.previous ?? null };
      }
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'taken' };
      }
      throw error;
    }
    const existing = await this.#sql.query<{ spark_pubkey_verified_at: Date | string | null }>(
      `SELECT spark_pubkey_verified_at FROM account WHERE id = $1`,
      [accountId],
    );
    if (existing[0] === undefined) {
      return { ok: false, reason: 'missing' };
    }
    return { ok: false, reason: 'frozen' };
  }

  async renameUsername(accountId: string, username: string): Promise<SetUsernameResult> {
    try {
      const rows = await this.#sql.query<{ previous: string | null }>(
        `UPDATE account AS a SET username = $2
           FROM (SELECT id, username AS previous FROM account WHERE id = $1 FOR UPDATE) AS before
          WHERE a.id = before.id
          RETURNING before.previous`,
        [accountId, username],
      );
      const row = rows[0];
      if (row !== undefined) {
        return { ok: true, previous: row.previous ?? null };
      }
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'taken' };
      }
      throw error;
    }
    return { ok: false, reason: 'missing' };
  }

  async claimProfileMessageId(
    accountId: string,
    expectedId: string | null,
    nextId: string,
  ): Promise<boolean> {
    const rows = await this.#sql.query<{ id: string }>(
      `UPDATE account
       SET profile_message_id = $3
       WHERE id = $1
         AND profile_message_id IS NOT DISTINCT FROM $2
       RETURNING id`,
      [accountId, expectedId, nextId],
    );
    return rows.length > 0;
  }

  async getAccount(id: string): Promise<Account | undefined> {
    const rows = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS}
       FROM account WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapAccount(row);
  }

  /**
   * Accounts for `ids` in one query (`WHERE id = ANY($1::uuid[])`). The driver
   * does not encode a JavaScript array for `uuid[]`, so the ids travel as one
   * array-literal string ({@link postgresTextArrayLiteral}).
   *
   * @param ids - Account ids; duplicates and unknown ids are allowed.
   * @returns The known accounts, each once (a row without a view key is left
   *   out, as in `listAccounts`); `[]` without a query for no ids.
   */
  async getAccounts(ids: readonly string[]): Promise<Account[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) {
      return [];
    }
    const rows = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS}
       FROM account WHERE id = ANY($1::uuid[])`,
      [postgresTextArrayLiteral(unique)],
    );
    const accounts: Account[] = [];
    for (const row of rows) {
      const mapped = mapAccount(row);
      if (mapped !== undefined) {
        accounts.push(mapped);
      }
    }
    return accounts;
  }

  /**
   * Up to two stored ids whose `lower(id::text)` starts with `$1`.
   *
   * @param prefix - Hex prefix; lowercased, not trimmed (`$1`).
   * @returns At most two id strings.
   */
  async listIdsByPrefix(prefix: string): Promise<string[]> {
    const rows = await this.#sql.query<{ id: string }>(
      `SELECT id::text AS id FROM account
       WHERE lower(id::text) LIKE $1 || '%'
       LIMIT 2`,
      [prefix.toLowerCase()],
    );
    return rows.map((row) => row.id);
  }

  async getAccountByViewKey(viewKey: string): Promise<Account | undefined> {
    const rows = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS}
       FROM account WHERE view_key = $1`,
      [viewKey],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapAccount(row);
  }

  async getAccountByUsername(username: string): Promise<Account | undefined> {
    const rows = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS}
       FROM account WHERE username IS NOT NULL AND lower(trim(username)) = lower(trim($1))`,
      [username],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapAccount(row);
  }

  async listAccountsByUsernamePrefix(
    prefix: string,
    limit: number,
  ): Promise<{ id: string; username: string; name: string }[]> {
    // Same boundaries as mentionAccountMatches. A token containing . _ - uses only whole-string starts.
    const boundaryOff = /[._-]/.test(prefix) ? '1' : '0';
    const rows = await this.#sql.query<{
      id: string;
      username: string;
      name: string | null;
    }>(
      `SELECT id::text AS id, username, name
FROM account
WHERE username IS NOT NULL AND trim(username) <> ''
  AND (
    $1 = ''
    OR lower(trim(username)) LIKE $1 || '%' ESCAPE '\\'
    OR lower(trim(coalesce(name, ''))) LIKE $1 || '%' ESCAPE '\\'
    OR (
      $3 = '0'
      AND (
        lower(trim(username)) LIKE '%-' || $1 || '%' ESCAPE '\\'
        OR lower(trim(username)) LIKE '%.' || $1 || '%' ESCAPE '\\'
        OR lower(trim(username)) LIKE '%\\_' || $1 || '%' ESCAPE '\\'
        OR lower(trim(coalesce(name, ''))) LIKE '%-' || $1 || '%' ESCAPE '\\'
        OR lower(trim(coalesce(name, ''))) LIKE '%.' || $1 || '%' ESCAPE '\\'
        OR lower(trim(coalesce(name, ''))) LIKE '%\\_' || $1 || '%' ESCAPE '\\'
        OR lower(trim(coalesce(name, ''))) LIKE '% ' || $1 || '%' ESCAPE '\\'
      )
    )
  )
ORDER BY lower(trim(username)) ASC, id::text ASC
LIMIT $2`,
      [mentionLikePattern(prefix), limit, boundaryOff],
    );
    return rows.map((row) => {
      const name = row.name === null || row.name.trim() === '' ? row.username : row.name.trim();
      return { id: row.id, username: row.username, name };
    });
  }

  async getAccountByPubkey(pubkey: string): Promise<Account | undefined> {
    const rows = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS}
       FROM account WHERE lower(nostr_pubkey) = lower(trim($1))`,
      [pubkey],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapAccount(row);
  }

  async isRetiredNostrPubkey(pubkey: string): Promise<boolean> {
    const rows = await this.#sql.query<{ retired: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM nostr_retired_key WHERE pubkey = lower(trim($1))
       ) AS retired`,
      [pubkey],
    );
    return rows[0]?.retired === true;
  }

  async accountHasPasskey(accountId: string): Promise<boolean> {
    const rows = await this.#sql.query<Record<string, unknown>>(
      'SELECT 1 FROM passkey_credential WHERE account_id = $1 LIMIT 1',
      [accountId],
    );
    return rows[0] !== undefined;
  }

  async deleteAccount(id: string): Promise<void> {
    await this.#sql.execute('DELETE FROM account WHERE id = $1', [id]);
  }

  /**
   * Lower-cased local part of every non-blank legacy `lightning_address`.
   *
   * @returns Handle per account id.
   */
  async listLegacyPayoutHandles(): Promise<Map<string, string>> {
    const rows = await this.#sql.query<{ id: string; handle: string }>(
      `SELECT id::text AS id, lower(btrim(split_part(btrim(lightning_address), '@', 1))) AS handle
       FROM account
       WHERE lightning_address IS NOT NULL AND btrim(lightning_address) <> ''`,
    );
    return new Map(rows.filter((row) => row.handle !== '').map((row) => [row.id, row.handle]));
  }

  async listAccounts(): Promise<Account[]> {
    const rows = await this.#sql.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS}
       FROM account ORDER BY created_at ASC, id ASC`,
    );
    const accounts: Account[] = [];
    for (const row of rows) {
      const mapped = mapAccount(row);
      if (mapped !== undefined) {
        accounts.push(mapped);
      }
    }
    return accounts;
  }

  async listPasskeyCredentials(): Promise<PasskeyCredential[]> {
    const rows = await this.#sql.query<PasskeyCredentialRow>(
      `SELECT credential_id, public_key, sign_count, account_id, created_at
       FROM passkey_credential
       ORDER BY created_at DESC, credential_id DESC`,
    );
    return rows.map((row) => mapPasskeyCredential(row));
  }

  async listSessions(): Promise<Session[]> {
    const rows = await this.#sql.query<SessionRow>(
      `SELECT token, account_id, created_at FROM auth_session
       ORDER BY created_at DESC, token DESC`,
    );
    return rows.map((row) => mapSession(row));
  }

  async listPasskeyChallenges(): Promise<PasskeyChallenge[]> {
    const rows = await this.#sql.query<PasskeyChallengeRow>(
      `SELECT id, type, challenge, account_id, consumed, created_at, requested_name
       FROM passkey_challenge
       ORDER BY created_at DESC, id DESC`,
    );
    return rows.map((row) => mapPasskeyChallenge(row));
  }

  async listNostrKeys(): Promise<NostrKeyListRow[]> {
    const rows = await this.#sql.query<{
      id: string;
      nostr_pubkey: string | null;
      nostr_nsec_ciphertext: Uint8Array | null;
      nostr_kek_id: number | null;
      nostr_key_custody: string | null;
      nostr_key_created_at: Date | string | null;
    }>(
      `SELECT id, nostr_pubkey, nostr_nsec_ciphertext, nostr_kek_id, nostr_key_custody, nostr_key_created_at
       FROM account`,
    );
    const listed: NostrKeyListRow[] = [];
    for (const row of rows) {
      const blob = row.nostr_nsec_ciphertext;
      const custody = row.nostr_key_custody === 'user' ? 'user' : 'custodial';
      listed.push({
        accountId: row.id,
        record: {
          pubkey: row.nostr_pubkey,
          ciphertext: blob === null || blob === undefined ? new Uint8Array() : new Uint8Array(blob),
          kekId: row.nostr_kek_id ?? 1,
          custody,
        },
        createdAt:
          row.nostr_key_created_at === null || row.nostr_key_created_at === undefined
            ? null
            : epochMs(row.nostr_key_created_at),
      });
    }
    return listed;
  }

  async createSession(session: Session): Promise<void> {
    await this.#evictExpiredSessions(session.createdAt);
    await this.#sql.execute(
      `INSERT INTO auth_session (token, account_id, created_at)
       VALUES ($1, $2, to_timestamp($3::double precision / 1000.0))`,
      [session.token, session.accountId, session.createdAt],
    );
  }

  async tryCreateSession(
    session: Session,
    gate?: { passkeyCredentialId: string },
  ): Promise<boolean> {
    await this.#evictExpiredSessions(session.createdAt);
    if (gate === undefined) {
      const rows = await this.#sql.query<{ token: string }>(
        `INSERT INTO auth_session (token, account_id, created_at)
         SELECT $1, id, to_timestamp($3::double precision / 1000.0)
         FROM account
         WHERE id = $2 AND session_refused IS NOT TRUE
         RETURNING token`,
        [session.token, session.accountId, session.createdAt],
      );
      return rows.length > 0;
    }
    // Lock the same account row commitRecovery locks, and insert only while
    // the authenticated credential still belongs to it. A recovery that
    // already holds the lock is waited out; its credential delete is then
    // visible and this insert writes nothing. A recovery that arrives second
    // deletes this session with the rest of the account's bearers.
    const rows = await this.#sql.query<{ token: string }>(
      `INSERT INTO auth_session (token, account_id, created_at)
       SELECT $1, account.id, to_timestamp($3::double precision / 1000.0)
       FROM account
       WHERE account.id = $2
         AND account.session_refused IS NOT TRUE
         AND EXISTS (
           SELECT 1 FROM passkey_credential
           WHERE credential_id = $4 AND account_id = account.id
         )
       FOR UPDATE OF account
       RETURNING token`,
      [session.token, session.accountId, session.createdAt, gate.passkeyCredentialId],
    );
    return rows.length > 0;
  }

  async setSessionRefused(accountId: string, refused: boolean): Promise<Account | undefined> {
    const rows = await this.#sql.query<AccountRow>(
      `UPDATE account SET session_refused = $2 WHERE id = $1
       RETURNING ${ACCOUNT_SELECT_COLUMNS}`,
      [accountId, refused],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapAccount(row);
  }

  async getSession(token: string): Promise<Session | undefined> {
    const rows = await this.#sql.query<SessionRow>(
      'SELECT token, account_id, created_at FROM auth_session WHERE token = $1',
      [token],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapSession(row);
  }

  async deleteAllSessions(): Promise<number> {
    const rows = await this.#sql.query<{ deleted: number | string }>(
      `WITH gone AS (DELETE FROM auth_session RETURNING 1)
       SELECT count(*)::int AS deleted FROM gone`,
    );
    return Number(rows[0]?.deleted ?? 0);
  }

  async createPasskeyChallenge(challenge: PasskeyChallenge): Promise<void> {
    await this.#evictExpiredPasskeyChallenges(challenge.createdAt);
    await this.#sql.execute(
      `INSERT INTO passkey_challenge (id, type, challenge, account_id, consumed, created_at, requested_name)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000.0), $7)`,
      [
        challenge.id,
        challenge.type,
        challenge.challenge,
        challenge.accountId,
        challenge.consumed,
        challenge.createdAt,
        challenge.requestedName ?? null,
      ],
    );
  }

  async getPasskeyChallenge(id: string): Promise<PasskeyChallenge | undefined> {
    const rows = await this.#sql.query<PasskeyChallengeRow>(
      `SELECT id, type, challenge, account_id, consumed, created_at, requested_name
       FROM passkey_challenge WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapPasskeyChallenge(row);
  }

  async updatePasskeyChallenge(challenge: PasskeyChallenge): Promise<boolean> {
    const rows = await this.#sql.query<{ id: string }>(
      `UPDATE passkey_challenge
       SET type = $2, challenge = $3, account_id = $4, consumed = $5,
           created_at = to_timestamp($6::double precision / 1000.0),
           requested_name = $7
       WHERE id = $1 AND consumed = false
       RETURNING id`,
      [
        challenge.id,
        challenge.type,
        challenge.challenge,
        challenge.accountId,
        challenge.consumed,
        challenge.createdAt,
        challenge.requestedName ?? null,
      ],
    );
    return rows[0] !== undefined;
  }

  async createPasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    try {
      const rows = await this.#sql.query<{ credential_id: string }>(
        `INSERT INTO passkey_credential (credential_id, public_key, sign_count, account_id, created_at)
         SELECT $1, $2, $3, $4, to_timestamp($5::double precision / 1000.0)
         WHERE NOT EXISTS (SELECT 1 FROM passkey_credential WHERE account_id = $4)
         ON CONFLICT (credential_id) DO NOTHING
         RETURNING credential_id`,
        [
          credential.credentialId,
          credential.publicKey,
          credential.signCount,
          credential.accountId,
          credential.createdAt,
        ],
      );
      return rows[0] !== undefined;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  async createFirstPasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    try {
      const rows = await this.#sql.query<{ id: string }>(
        `WITH locked AS (
           SELECT id FROM account
           WHERE id = $4
             AND session_refused IS NOT TRUE
             AND wallet_required IS NOT TRUE
           FOR UPDATE
         ),
         inserted AS (
           INSERT INTO passkey_credential (credential_id, public_key, sign_count, account_id, created_at)
           SELECT $1, $2, $3, locked.id, to_timestamp($5::double precision / 1000.0)
           FROM locked
           WHERE NOT EXISTS (
             SELECT 1 FROM passkey_credential WHERE account_id = locked.id
           )
           ON CONFLICT (credential_id) DO NOTHING
           RETURNING credential_id, account_id
         ),
         flagged AS (
           UPDATE account
           SET wallet_required = TRUE
           FROM inserted
           WHERE account.id = inserted.account_id
           RETURNING account.id
         )
         SELECT id FROM flagged`,
        [
          credential.credentialId,
          credential.publicKey,
          credential.signCount,
          credential.accountId,
          credential.createdAt,
        ],
      );
      return rows[0] !== undefined;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  async addSeedPasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    try {
      const rows = await this.#sql.query<{ id: string }>(
        // FOR UPDATE is on the account CTE: PostgreSQL rejects FOR UPDATE inside WHERE EXISTS.
        `WITH locked AS (
           SELECT id FROM account
           WHERE id = $4
             AND wallet_required IS NOT TRUE
             AND session_refused IS NOT TRUE
           FOR UPDATE
         ),
         inserted AS (
           INSERT INTO passkey_credential (credential_id, public_key, sign_count, account_id, created_at)
           SELECT $1, $2, $3, locked.id, to_timestamp($5::double precision / 1000.0)
           FROM locked
           ON CONFLICT (credential_id) DO NOTHING
           RETURNING credential_id, account_id
         ),
         flagged AS (
           UPDATE account
           SET wallet_required = TRUE
           FROM inserted
           WHERE account.id = inserted.account_id
           RETURNING account.id
         )
         SELECT id FROM flagged`,
        [
          credential.credentialId,
          credential.publicKey,
          credential.signCount,
          credential.accountId,
          credential.createdAt,
        ],
      );
      return rows[0] !== undefined;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  async getPasskeyCredential(credentialId: string): Promise<PasskeyCredential | undefined> {
    const rows = await this.#sql.query<PasskeyCredentialRow>(
      `SELECT credential_id, public_key, sign_count, account_id, created_at
       FROM passkey_credential WHERE credential_id = $1`,
      [credentialId],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapPasskeyCredential(row);
  }

  async getPasskeyCredentialForAccount(accountId: string): Promise<PasskeyCredential | undefined> {
    const rows = await this.#sql.query<PasskeyCredentialRow>(
      `SELECT credential_id, public_key, sign_count, account_id, created_at
       FROM passkey_credential WHERE account_id = $1
       ORDER BY created_at DESC, credential_id COLLATE "C" DESC
       LIMIT 1`,
      [accountId],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapPasskeyCredential(row);
  }

  async replacePasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    try {
      const rows = await this.#sql.query<{ credential_id: string }>(
        `WITH deleted AS (
           DELETE FROM passkey_credential WHERE account_id = $4 RETURNING credential_id
         )
         INSERT INTO passkey_credential (credential_id, public_key, sign_count, account_id, created_at)
         SELECT $1, $2, $3, $4, to_timestamp($5::double precision / 1000.0)
         WHERE EXISTS (SELECT 1 FROM deleted)
         RETURNING credential_id`,
        [
          credential.credentialId,
          credential.publicKey,
          credential.signCount,
          credential.accountId,
          credential.createdAt,
        ],
      );
      return rows[0] !== undefined;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  async updatePasskeyCredential(credential: PasskeyCredential): Promise<boolean> {
    const rows = await this.#sql.query<{ credential_id: string }>(
      `UPDATE passkey_credential
       SET sign_count = $2
       WHERE credential_id = $1
         AND (
           ($2 = 0 AND sign_count = 0)
           OR $2 > sign_count
         )
       RETURNING credential_id`,
      [credential.credentialId, credential.signCount],
    );
    return rows[0] !== undefined;
  }

  async getNostrPublicKey(accountId: string): Promise<string | undefined> {
    const rows = await this.#sql.query<{ nostr_pubkey: string | null }>(
      'SELECT nostr_pubkey FROM account WHERE id = $1',
      [accountId],
    );
    const pubkey = rows[0]?.nostr_pubkey;
    return pubkey === null || pubkey === undefined ? undefined : pubkey;
  }

  async getNostrSecret(accountId: string): Promise<Uint8Array | undefined> {
    const rows = await this.#sql.query<{ nostr_nsec_ciphertext: Uint8Array | null }>(
      'SELECT nostr_nsec_ciphertext FROM account WHERE id = $1',
      [accountId],
    );
    const blob = rows[0]?.nostr_nsec_ciphertext;
    return blob === null || blob === undefined ? undefined : new Uint8Array(blob);
  }

  async setNostrKeyIfAbsent(
    accountId: string,
    record: NostrKeyRecord,
  ): Promise<'inserted' | 'exists'> {
    const rows = await this.#sql.query<{ nostr_pubkey: string }>(
      `UPDATE account
       SET nostr_pubkey = $2,
           nostr_nsec_ciphertext = $3,
           nostr_kek_id = $4,
           nostr_key_custody = $5,
           nostr_key_created_at = now()
       WHERE id = $1 AND nostr_pubkey IS NULL
       RETURNING nostr_pubkey`,
      [accountId, record.pubkey, record.ciphertext, record.kekId, record.custody],
    );
    return rows[0] === undefined ? 'exists' : 'inserted';
  }

  async listAccountIdsWithoutNostrKey(limit: number): Promise<string[]> {
    const rows = await this.#sql.query<{ id: string }>(
      `SELECT id FROM account WHERE nostr_pubkey IS NULL
       ORDER BY created_at ASC, id ASC LIMIT $1`,
      [limit],
    );
    return rows.map((row) => row.id);
  }

  /**
   * Account ids at the moderator rank or above.
   *
   * @returns Ids from
   *   `SELECT id FROM account WHERE role IN ('moderator', 'software_developer', 'fond', 'initiator', 'founder')`.
   */
  async listStaffAccountIds(): Promise<string[]> {
    const rows = await this.#sql.query<{ id: string }>(
      `SELECT id FROM account WHERE role IN ('moderator', 'software_developer', 'fond', 'initiator', 'founder')`,
    );
    return rows.map((row) => row.id);
  }

  async getPendingRecovery(accountId: string, now: number): Promise<PendingRecovery | undefined> {
    return this.#livePendingRecovery('account_id', accountId, now);
  }

  async getPendingRecoveryByNewSparkPubkey(
    sparkPubkey: string,
    now: number,
  ): Promise<PendingRecovery | undefined> {
    return this.#livePendingRecovery('new_spark_pubkey', sparkPubkey, now);
  }

  async getPendingRecoveryByCredentialId(
    credentialId: string,
    now: number,
  ): Promise<PendingRecovery | undefined> {
    return this.#livePendingRecovery('credential_id', credentialId, now);
  }

  async startRecoveryChallenge(input: {
    accountId: string;
    oldSparkPubkey: string;
    challenge: PasskeyChallenge;
    now: number;
  }): Promise<RecoveryStartResult> {
    return this.#recoveryTransactions().begin(async (tx) => {
      const account = await lockRecoveryAccount(tx, input.accountId);
      if (!holdsVerifiedKey(account, input.oldSparkPubkey)) {
        return 'changed';
      }
      const pending = await tx.query<{ forwarded_at: Date | string | null }>(
        'SELECT forwarded_at FROM pending_recovery WHERE account_id = $1 FOR UPDATE',
        [input.accountId],
      );
      if (pending.some((row) => row.forwarded_at !== null)) {
        return 'forwarded';
      }
      await tx.query('DELETE FROM pending_recovery WHERE account_id = $1', [input.accountId]);
      await tx.query(
        `UPDATE passkey_challenge SET consumed = true
         WHERE account_id = $1 AND type = 'recovery' AND consumed = false`,
        [input.accountId],
      );
      await tx.query(
        'DELETE FROM passkey_challenge WHERE created_at < to_timestamp($1::double precision / 1000.0)',
        [input.now - CHALLENGE_TTL_MS],
      );
      const challenge = input.challenge;
      await tx.query(
        `INSERT INTO passkey_challenge (id, type, challenge, account_id, consumed, created_at, requested_name)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000.0), $7)`,
        [
          challenge.id,
          challenge.type,
          challenge.challenge,
          challenge.accountId,
          challenge.consumed,
          challenge.createdAt,
          challenge.requestedName ?? null,
        ],
      );
      return 'started';
    });
  }

  async storePendingRecovery(input: {
    challengeId: string;
    pending: PendingRecovery;
    now: number;
  }): Promise<RecoveryStoreResult> {
    const { pending, now } = input;
    return this.#recoveryTransactions().begin(async (tx) => {
      const account = await lockRecoveryAccount(tx, pending.accountId);
      if (!holdsVerifiedKey(account, pending.oldSparkPubkey)) {
        return 'changed';
      }
      const challenges = await tx.query<{ consumed: boolean; created_at: Date | string }>(
        `SELECT consumed, created_at FROM passkey_challenge
         WHERE id = $1 AND type = 'recovery' AND account_id = $2 FOR UPDATE`,
        [input.challengeId, pending.accountId],
      );
      const challenge = challenges[0];
      if (challenge === undefined || now - epochMs(challenge.created_at) > CHALLENGE_TTL_MS) {
        return 'challenge';
      }
      await tx.query(
        `DELETE FROM pending_recovery
         WHERE forwarded_at IS NULL AND created_at < to_timestamp($1::double precision / 1000.0)`,
        [now - CHALLENGE_TTL_MS],
      );
      const existing = await tx.query<{ credential_id: string; new_spark_pubkey: string }>(
        'SELECT credential_id, new_spark_pubkey FROM pending_recovery WHERE account_id = $1',
        [pending.accountId],
      );
      const stored = existing[0];
      if (challenge.consumed) {
        return stored !== undefined &&
          stored.credential_id === pending.credentialId &&
          stored.new_spark_pubkey === pending.newSparkPubkey
          ? 'same'
          : 'challenge';
      }
      if (stored !== undefined) {
        return 'pending';
      }
      const keyInUse = await tx.query<{ one: number }>(
        `SELECT 1 AS one FROM account WHERE spark_pubkey = $1
         UNION ALL SELECT 1 AS one FROM previous_wallet WHERE spark_pubkey = $1
         UNION ALL SELECT 1 AS one FROM pending_recovery WHERE new_spark_pubkey = $1
         LIMIT 1`,
        [pending.newSparkPubkey],
      );
      if (keyInUse.length > 0) {
        return 'key';
      }
      const credentialInUse = await tx.query<{ one: number }>(
        `SELECT 1 AS one FROM passkey_credential WHERE credential_id = $1
         UNION ALL SELECT 1 AS one FROM pending_recovery WHERE credential_id = $1
         LIMIT 1`,
        [pending.credentialId],
      );
      if (credentialInUse.length > 0) {
        return 'credential';
      }
      await tx.query(
        'UPDATE passkey_challenge SET consumed = true WHERE id = $1 AND consumed = false',
        [input.challengeId],
      );
      // A unique violation here propagates unmapped and rolls the step back.
      await tx.query(
        `INSERT INTO pending_recovery (account_id, old_spark_pubkey, new_spark_pubkey, credential_id, public_key, sign_count, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000.0))`,
        [
          pending.accountId,
          pending.oldSparkPubkey,
          pending.newSparkPubkey,
          pending.credentialId,
          pending.publicKey,
          pending.signCount,
          pending.createdAt,
        ],
      );
      return 'stored';
    });
  }

  async markRecoveryForwarded(input: {
    newSparkPubkey: string;
    oldSparkPubkey: string;
    username: string;
    now: number;
  }): Promise<PendingRecovery | undefined> {
    const transactions = this.#recoveryTransactions();
    const owners = await this.#sql.query<{ account_id: string }>(
      'SELECT account_id FROM pending_recovery WHERE new_spark_pubkey = $1',
      [input.newSparkPubkey],
    );
    const accountId = owners[0]?.account_id;
    if (accountId === undefined) {
      return undefined;
    }
    return transactions.begin(async (tx) => {
      const account = await lockRecoveryAccount(tx, accountId);
      if (
        !holdsVerifiedKey(account, input.oldSparkPubkey) ||
        account.username === null ||
        account.username.trim().toLowerCase() !== input.username
      ) {
        return undefined;
      }
      const rows = await tx.query<PendingRecoveryRow>(
        `UPDATE pending_recovery SET forwarded_at = to_timestamp($5::double precision / 1000.0)
         WHERE account_id = $1 AND new_spark_pubkey = $2 AND old_spark_pubkey = $3 AND forwarded_at IS NULL
           AND created_at >= to_timestamp($4::double precision / 1000.0)
         RETURNING ${PENDING_RECOVERY_COLUMNS}`,
        [
          accountId,
          input.newSparkPubkey,
          input.oldSparkPubkey,
          input.now - CHALLENGE_TTL_MS,
          input.now,
        ],
      );
      const row = rows[0];
      return row === undefined ? undefined : mapPendingRecovery(row);
    });
  }

  async commitRecovery(input: {
    accountId: string;
    newSparkPubkey: string;
    now: number;
  }): Promise<RecoveryCommitResult> {
    return this.#recoveryTransactions().begin(async (tx) => {
      const account = await lockRecoveryAccount(tx, input.accountId);
      if (account === undefined) {
        return 'gone';
      }
      const rows = await tx.query<PendingRecoveryRow>(
        `SELECT ${PENDING_RECOVERY_COLUMNS} FROM pending_recovery
         WHERE account_id = $1 AND new_spark_pubkey = $2 AND forwarded_at IS NOT NULL
         FOR UPDATE`,
        [input.accountId, input.newSparkPubkey],
      );
      const row = rows[0];
      if (row === undefined) {
        return 'gone';
      }
      const pending = mapPendingRecovery(row);
      if (
        account.spark_pubkey !== pending.oldSparkPubkey ||
        account.spark_pubkey_verified_at === null
      ) {
        await tx.query('DELETE FROM pending_recovery WHERE account_id = $1', [input.accountId]);
        return 'changed';
      }
      await tx.query(
        `INSERT INTO previous_wallet (account_id, spark_pubkey, spark_address, replaced_at)
         VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000.0))`,
        [
          input.accountId,
          pending.oldSparkPubkey,
          account.spark_address ?? encodeSparkAddress(pending.oldSparkPubkey),
          input.now,
        ],
      );
      await tx.query('DELETE FROM passkey_credential WHERE account_id = $1', [input.accountId]);
      await tx.query(
        `INSERT INTO passkey_credential (credential_id, public_key, sign_count, account_id, created_at)
         VALUES ($1, $2, $3, $4, to_timestamp($5::double precision / 1000.0))`,
        [pending.credentialId, pending.publicKey, pending.signCount, input.accountId, input.now],
      );
      await tx.query('DELETE FROM auth_session WHERE account_id = $1', [input.accountId]);
      await tx.query('DELETE FROM push_subscription WHERE account_id = $1', [input.accountId]);
      await tx.query(
        `UPDATE account SET spark_pubkey = $2, spark_address = $3, wallet_required = TRUE,
           spark_pubkey_current_since = to_timestamp($4::double precision / 1000.0)
         WHERE id = $1`,
        [
          input.accountId,
          pending.newSparkPubkey,
          encodeSparkAddress(pending.newSparkPubkey),
          input.now,
        ],
      );
      await tx.query(
        `UPDATE passkey_challenge SET consumed = true
         WHERE account_id = $1 AND type = 'recovery' AND consumed = false`,
        [input.accountId],
      );
      await tx.query('DELETE FROM pending_recovery WHERE account_id = $1', [input.accountId]);
      return 'committed';
    });
  }

  async dropPendingRecovery(input: {
    accountId: string;
    newSparkPubkey: string;
  }): Promise<boolean> {
    const rows = await this.#sql.query<{ account_id: string }>(
      `DELETE FROM pending_recovery WHERE account_id = $1 AND new_spark_pubkey = $2
       RETURNING account_id`,
      [input.accountId, input.newSparkPubkey],
    );
    return rows.length > 0;
  }

  async getPreviousWalletBySparkPubkey(sparkPubkey: string): Promise<PreviousWallet | undefined> {
    const rows = await this.#sql.query<PreviousWalletRow>(
      `SELECT ${PREVIOUS_WALLET_COLUMNS} FROM previous_wallet WHERE spark_pubkey = $1
       ORDER BY replaced_at DESC, account_id DESC LIMIT 1`,
      [sparkPubkey],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapPreviousWallet(row);
  }

  async listPreviousWallets(accountId: string): Promise<PreviousWallet[]> {
    const rows = await this.#sql.query<PreviousWalletRow>(
      `SELECT ${PREVIOUS_WALLET_COLUMNS} FROM previous_wallet WHERE account_id = $1
       ORDER BY replaced_at DESC, spark_pubkey COLLATE "C" ASC`,
      [accountId],
    );
    return rows.map((row) => mapPreviousWallet(row));
  }

  async dropPreviousWallet(accountId: string, sparkPubkey: string): Promise<boolean> {
    const rows = await this.#sql.query<{ dropped: number | string }>(
      `WITH gone AS (DELETE FROM previous_wallet WHERE account_id = $1 AND spark_pubkey = $2 RETURNING spark_pubkey),
            share AS (DELETE FROM recovery_share WHERE account_id = $1 AND spark_pubkey IN (SELECT spark_pubkey FROM gone))
       SELECT count(*)::int AS dropped FROM gone`,
      [accountId, sparkPubkey],
    );
    return Number(rows[0]?.dropped ?? 0) > 0;
  }

  async putRecoveryShare(input: {
    accountId: string;
    sparkPubkey: string;
    ciphertext: Uint8Array;
    now: number;
  }): Promise<RecoveryShareResult> {
    return this.#recoveryTransactions().begin(async (tx) => {
      const account = await lockRecoveryAccount(tx, input.accountId);
      if (
        account === undefined ||
        account.spark_pubkey !== input.sparkPubkey ||
        account.spark_pubkey_verified_at === null
      ) {
        return 'changed';
      }
      const existing = await tx.query<{ one: number }>(
        'SELECT 1 AS one FROM recovery_share WHERE account_id = $1 AND spark_pubkey = $2',
        [input.accountId, input.sparkPubkey],
      );
      await tx.query(
        `INSERT INTO recovery_share (account_id, spark_pubkey, recovery_share_ciphertext, stored_at)
         VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000.0))
         ON CONFLICT (account_id, spark_pubkey) DO UPDATE
           SET recovery_share_ciphertext = EXCLUDED.recovery_share_ciphertext, stored_at = EXCLUDED.stored_at`,
        [input.accountId, input.sparkPubkey, input.ciphertext, input.now],
      );
      return existing.length > 0 ? 'replaced' : 'stored';
    });
  }

  async hasRecoveryShareForVerifiedWallet(accountId: string): Promise<boolean> {
    const rows = await this.#sql.query<{ stored: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM account a JOIN recovery_share s ON s.account_id = a.id AND s.spark_pubkey = a.spark_pubkey
                      WHERE a.id = $1 AND a.spark_pubkey_verified_at IS NOT NULL) AS stored`,
      [accountId],
    );
    return rows[0]?.stored === true;
  }

  async listHeldShareBoxes(accountId: string): Promise<HeldShareBox[]> {
    const rows = await this.#sql.query<HeldShareBoxRow>(
      `SELECT id, ciphertext, owner_account_id::text AS owner_account_id, created_at, updated_at
       FROM held_share_box WHERE account_id = $1
       ORDER BY created_at ASC, id COLLATE "C" ASC`,
      [accountId],
    );
    return rows.map((row) => ({
      id: row.id,
      ciphertext: new Uint8Array(row.ciphertext),
      ownerAccountId: row.owner_account_id,
      createdAt: epochMs(row.created_at),
      updatedAt: epochMs(row.updated_at),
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
    return this.#recoveryTransactions().begin(async (tx) => {
      // The account lock serializes the count check with the account's other creates.
      const ownerExists = await lockHolderAndOwner(tx, input.accountId, input.ownerAccountId);
      const existing = await tx.query<{ account_id: string }>(
        'SELECT account_id FROM held_share_box WHERE id = $1',
        [input.id],
      );
      const owner = existing[0]?.account_id;
      if (owner !== undefined && owner !== input.accountId) {
        return 'taken';
      }
      if (!ownerExists) {
        return 'unknown_owner';
      }
      if (owner === undefined) {
        const counted = await tx.query<{ boxes: number | string }>(
          'SELECT count(*)::int AS boxes FROM held_share_box WHERE account_id = $1',
          [input.accountId],
        );
        if (Number(counted[0]?.boxes ?? 0) >= input.limit) {
          return 'full';
        }
      }
      // Another account's create of the same id in between leaves the row
      // unchanged: the conditional update returns no row. Without an owner a
      // replace keeps the stored label.
      const written = await tx.query<{ id: string }>(
        `INSERT INTO held_share_box (id, account_id, ciphertext, created_at, updated_at, owner_account_id)
         VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000.0), to_timestamp($4::double precision / 1000.0), $5::uuid)
         ON CONFLICT (id) DO UPDATE
           SET ciphertext = EXCLUDED.ciphertext, updated_at = EXCLUDED.updated_at,
               owner_account_id = COALESCE(EXCLUDED.owner_account_id, held_share_box.owner_account_id)
           WHERE held_share_box.account_id = EXCLUDED.account_id
         RETURNING id`,
        [input.id, input.accountId, input.ciphertext, input.now, input.ownerAccountId ?? null],
      );
      if (written.length === 0) {
        return 'taken';
      }
      return owner === undefined ? 'created' : 'replaced';
    });
  }

  async labelHeldShareBox(input: {
    accountId: string;
    id: string;
    ownerAccountId: string;
  }): Promise<HeldShareBoxLabelResult> {
    return this.#recoveryTransactions().begin(async (tx) => {
      // The holder lock serializes the label with the account's PUT of the box.
      // `DELETE /me/held-shares/:id` takes no account lock, so the box row
      // itself is locked: a delete waits for this transaction, or, when it
      // committed first, the read finds no row.
      const ownerExists = await lockHolderAndOwner(tx, input.accountId, input.ownerAccountId);
      const boxes = await tx.query<{ owner_account_id: string | null }>(
        `SELECT owner_account_id::text AS owner_account_id FROM held_share_box
         WHERE id = $1 AND account_id = $2
         FOR UPDATE`,
        [input.id, input.accountId],
      );
      const box = boxes[0];
      if (box === undefined) {
        return 'missing';
      }
      if (!ownerExists) {
        return 'unknown_owner';
      }
      if (box.owner_account_id === input.ownerAccountId) {
        return 'same';
      }
      if (box.owner_account_id !== null) {
        return 'labeled_other';
      }
      // Only the label: the ciphertext and both times stay as they are. The
      // answer follows the row the update returns, never the earlier read.
      const written = await tx.query<{ id: string }>(
        `UPDATE held_share_box SET owner_account_id = $3::uuid
         WHERE id = $1 AND account_id = $2 AND owner_account_id IS NULL
         RETURNING id`,
        [input.id, input.accountId, input.ownerAccountId],
      );
      return written.length === 0 ? 'missing' : 'labeled';
    });
  }

  async listHeldShareBoxLinks(accountId: string): Promise<HeldShareBoxLinks> {
    // One statement, so the lists and the unlabeled count come from one
    // snapshot: a label committed in between cannot drop a box from both.
    // The count row is always there; without a box its link columns are NULL.
    const rows = await this.#sql.query<HeldShareBoxLinkRow>(
      `SELECT b.id, b.account_id::text AS account_id, b.owner_account_id::text AS owner_account_id,
              b.created_at, counted.boxes
       FROM (SELECT count(*)::int AS boxes FROM held_share_box
             WHERE owner_account_id IS NULL AND account_id <> $1) AS counted
       LEFT JOIN held_share_box AS b ON b.account_id = $1 OR b.owner_account_id = $1
       ORDER BY b.created_at ASC, b.id COLLATE "C" ASC`,
      [accountId],
    );
    const links: HeldShareBoxLink[] = [];
    for (const row of rows) {
      // `account_id` and `created_at` are NOT NULL, so a row with a box id has both.
      if (row.id !== null) {
        links.push({
          id: row.id,
          holderAccountId: row.account_id as string,
          ownerAccountId: row.owner_account_id,
          createdAt: epochMs(row.created_at as Date | string),
        });
      }
    }
    return {
      holds: links.filter((link) => link.holderAccountId === accountId),
      heldBy: links.filter((link) => link.ownerAccountId === accountId),
      unlabeledElsewhere: Number(rows[0]?.boxes ?? 0),
    };
  }

  async deleteHeldShareBox(accountId: string, id: string): Promise<void> {
    await this.#sql.execute('DELETE FROM held_share_box WHERE id = $1 AND account_id = $2', [
      id,
      accountId,
    ]);
  }

  /**
   * The transaction port of the locked social recovery steps.
   *
   * @throws Error('auth transactions are not configured') without one.
   */
  #recoveryTransactions(): MergeDb {
    const transactions = this.#transactions;
    if (transactions === undefined) {
      throw new Error('auth transactions are not configured');
    }
    return transactions;
  }

  /** One pending recovery by a unique column, unless it is unforwarded and expired. */
  async #livePendingRecovery(
    column: 'account_id' | 'new_spark_pubkey' | 'credential_id',
    value: string,
    now: number,
  ): Promise<PendingRecovery | undefined> {
    const rows = await this.#sql.query<PendingRecoveryRow>(
      `SELECT ${PENDING_RECOVERY_COLUMNS} FROM pending_recovery
       WHERE ${column} = $1 AND (forwarded_at IS NOT NULL OR created_at >= to_timestamp($2::double precision / 1000.0))`,
      [value, now - CHALLENGE_TTL_MS],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapPendingRecovery(row);
  }

  async #evictExpiredSessions(now: number): Promise<void> {
    const cutoff = now - SESSION_TTL_MS;
    await this.#sql.execute(
      'DELETE FROM auth_session WHERE created_at < to_timestamp($1::double precision / 1000.0)',
      [cutoff],
    );
  }

  async #evictExpiredPasskeyChallenges(now: number): Promise<void> {
    const cutoff = now - CHALLENGE_TTL_MS;
    await this.#sql.execute(
      'DELETE FROM passkey_challenge WHERE created_at < to_timestamp($1::double precision / 1000.0)',
      [cutoff],
    );
  }
}

function epochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

const ACCOUNT_ROLES: ReadonlySet<string> = new Set(ROLE_ORDER);

function parseRole(raw: string): AccountRole {
  if (ACCOUNT_ROLES.has(raw)) {
    return raw as AccountRole;
  }
  throw new Error(`Unknown account role "${raw}"`);
}

/**
 * Map a DB row to {@link Account}. Rows with a null `view_key` are skipped
 * (pre-backfill or incomplete migration) rather than inventing a key on read.
 */
function mapAccount(row: AccountRow): Account | undefined {
  if (row.view_key === null) {
    return undefined;
  }
  return {
    id: row.id,
    linkingKey: row.linking_key,
    role: parseRole(row.role),
    name: row.name,
    location: row.location ?? null,
    forumLawsDismissed: row.forum_laws_dismissed,
    walletIntroSeen: row.wallet_intro_seen === true,
    hadExternalWallet: row.had_external_wallet === true,
    viewKey: row.view_key,
    createdAt: epochMs(row.created_at),
    rulesAgreedAt: row.rules_agreed_at === null ? null : epochMs(row.rules_agreed_at),
    isPlatform: row.is_platform === true,
    nameSkippedAt:
      row.name_skipped_at === null || row.name_skipped_at === undefined
        ? null
        : epochMs(row.name_skipped_at),
    lightningAddressSkippedAt:
      row.lightning_address_skipped_at === null || row.lightning_address_skipped_at === undefined
        ? null
        : epochMs(row.lightning_address_skipped_at),
    profileMessageId: row.profile_message_id ?? null,
    notificationLevel: parseNotificationLevel(row.notification_level),
    notifyHearts: row.notify_hearts !== false,
    heartSats: parseHeartSats(
      typeof row.heart_sats === 'string' ? Number(row.heart_sats) : row.heart_sats,
    ),
    amountUnit: parseAmountUnit(row.amount_unit),
    locale: parseStoredLocale(row.locale),
    fiat: parseStoredFiat(row.fiat),
    username: row.username ?? null,
    sessionRefused: row.session_refused === true,
    walletRequired: row.wallet_required === true,
    walletBackupSeenAt:
      row.wallet_backup_seen_at === null || row.wallet_backup_seen_at === undefined
        ? null
        : epochMs(row.wallet_backup_seen_at),
    sparkPubkey: row.spark_pubkey ?? null,
    sparkPubkeyVerifiedAt:
      row.spark_pubkey_verified_at === null || row.spark_pubkey_verified_at === undefined
        ? null
        : epochMs(row.spark_pubkey_verified_at),
  };
}

function mapSession(row: SessionRow): Session {
  return {
    token: row.token,
    accountId: row.account_id,
    createdAt: epochMs(row.created_at),
  };
}

/**
 * Lock the account row first in a social recovery step.
 *
 * @param tx - Open transaction.
 * @param accountId - Account to lock.
 * @returns The locked row, or `undefined` when the account does not exist.
 */
async function lockRecoveryAccount(
  tx: MergeTx,
  accountId: string,
): Promise<LockedRecoveryAccountRow | undefined> {
  const rows = await tx.query<LockedRecoveryAccountRow>(
    `SELECT id, username, spark_pubkey, spark_address, spark_pubkey_verified_at, session_refused
     FROM account WHERE id = $1 FOR UPDATE`,
    [accountId],
  );
  return rows[0];
}

/**
 * Lock a held-share holder's account row as {@link lockRecoveryAccount} does
 * and, when given, the owner's account row `FOR KEY SHARE`, so the owner
 * cannot be deleted before the write commits. Both rows are locked in account
 * id order (lowercase ids, so the string order is the uuid order that
 * `mergeAccounts` locks its two rows in), so two holders who label boxes with
 * each other, or a label and a merge of the same two accounts, cannot deadlock.
 *
 * @param tx - Open transaction.
 * @param holderId - Holder account id.
 * @param ownerId - Owner account id, or `undefined` for none.
 * @returns Whether the owner account exists (`true` without an owner).
 */
async function lockHolderAndOwner(
  tx: MergeTx,
  holderId: string,
  ownerId: string | undefined,
): Promise<boolean> {
  if (ownerId === undefined) {
    await lockRecoveryAccount(tx, holderId);
    return true;
  }
  const lockOwner = async (): Promise<boolean> =>
    (await tx.query('SELECT id FROM account WHERE id = $1 FOR KEY SHARE', [ownerId])).length !== 0;
  if (ownerId < holderId) {
    const exists = await lockOwner();
    await lockRecoveryAccount(tx, holderId);
    return exists;
  }
  await lockRecoveryAccount(tx, holderId);
  return lockOwner();
}

/** Whether the locked account holds `sparkPubkey` verified and is not session-refused. */
function holdsVerifiedKey(
  account: LockedRecoveryAccountRow | undefined,
  sparkPubkey: string,
): account is LockedRecoveryAccountRow {
  return (
    account !== undefined &&
    account.spark_pubkey === sparkPubkey &&
    account.spark_pubkey_verified_at !== null &&
    account.session_refused !== true
  );
}

function mapPendingRecovery(row: PendingRecoveryRow): PendingRecovery {
  return {
    accountId: row.account_id,
    oldSparkPubkey: row.old_spark_pubkey,
    newSparkPubkey: row.new_spark_pubkey,
    credentialId: row.credential_id,
    publicKey: new Uint8Array(row.public_key),
    signCount: row.sign_count,
    createdAt: epochMs(row.created_at),
    forwardedAt: row.forwarded_at === null ? null : epochMs(row.forwarded_at),
  };
}

function mapPreviousWallet(row: PreviousWalletRow): PreviousWallet {
  return {
    accountId: row.account_id,
    sparkPubkey: row.spark_pubkey,
    sparkAddress: row.spark_address,
    replacedAt: epochMs(row.replaced_at),
  };
}

function parsePasskeyChallengeType(raw: string): PasskeyChallengeType {
  if (
    raw === 'register' ||
    raw === 'authenticate' ||
    raw === 'replace' ||
    raw === 'seed' ||
    raw === 'recovery'
  ) {
    return raw;
  }
  throw new Error(`Unknown passkey challenge type "${raw}"`);
}

function mapPasskeyChallenge(row: PasskeyChallengeRow): PasskeyChallenge {
  return {
    id: row.id,
    type: parsePasskeyChallengeType(row.type),
    challenge: row.challenge,
    accountId: row.account_id,
    consumed: row.consumed,
    createdAt: epochMs(row.created_at),
    requestedName: row.requested_name ?? null,
  };
}

function mapPasskeyCredential(row: PasskeyCredentialRow): PasskeyCredential {
  const raw = row.public_key;
  return {
    credentialId: row.credential_id,
    publicKey: raw instanceof Uint8Array ? raw : new Uint8Array(raw),
    signCount: row.sign_count,
    accountId: row.account_id,
    createdAt: epochMs(row.created_at),
  };
}
