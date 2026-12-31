import { HEART_SATS_MAX } from '@/lib/config';
import { WELCOME_INVOICE_RESERVATION_SCHEMA_SQL } from '@/lib/welcome-reservation';

/**
 * Idempotent DDL for the auth tables. Applied once at process boot when
 * `DATABASE_URL` is set. `CREATE TABLE IF NOT EXISTS` is safe to re-run;
 * `ALTER TABLE` backfills `account.name`, nullable `linking_key`,
 * `forum_laws_dismissed`, `rules_agreed_at`, `notification_level`,
 * `amount_unit`, `locale`, `fiat`, `session_refused`, `wallet_required`,
 * `wallet_backup_seen_at`, `spark_pubkey`, `spark_pubkey_verified_at`,
 * `spark_pubkey_current_since` (backfilled once from the later of
 * `spark_pubkey_verified_at` and the newest `previous_wallet.replaced_at`),
 * `notify_hearts`, `heart_sats`, `wallet_intro_seen`, `spark_address`, and
 * `passkey_challenge.requested_name` on databases created before those
 * columns existed. `spark_address` values are filled by `backfillSparkAddresses`, not here.
 * A pre-role-label database is migrated by the block below: only when
 * `account.staff_tag` exists, rows with `staff_tag = 'software_developer'`
 * get `role = 'software_developer'` while their current role is `basis`,
 * `verified`, `moderator`, or `fond` (every rank below software developer),
 * then the old label column is dropped. The block takes
 * {@link STAFF_TAG_MIGRATION_LOCK} first, so concurrent boots run it one at a
 * time. The old boot statement gave `dansw` that label, so the label alone
 * carries `dansw`.
 * Also creates `passkey_renew_attempt` (failed, cancelled, and
 * server-written succeeded seed rows), and the social recovery tables
 * `recovery_share` (the encrypted 21.gifts share per account and wallet key),
 * `pending_recovery` (at most one per account), and `previous_wallet` (wallet
 * keys an account had before a recovery commit), `held_share_box` (opaque
 * encrypted boxes a holder keeps other members' shares in, deleted with the
 * holder's account; nullable `owner_account_id` is added on databases created
 * before it existed, with no value backfill, and is set to NULL when the owner
 * account is deleted), plus the welcome-invoice reservation that account merges reconcile
 * and an index on the open passkey challenges of an account and type.
 * `locale` and `fiat` are backfilled as nullable (no value backfill of
 * existing rows).
 * Drops leftover `auth_challenge` from LNURL-auth.
 */

/**
 * Fixed `pg_advisory_xact_lock` key of the staff-tag role migration. The `DO`
 * block of {@link AUTH_SCHEMA_SQL} takes it first, so the check for
 * `account.staff_tag` and the UPDATE/DROP of concurrent boots run one at a
 * time instead of both seeing the column and the second failing with
 * `column "staff_tag" does not exist` after the first commits.
 */
const STAFF_TAG_MIGRATION_LOCK = 21_499_002;

/** Ordered CREATE/ALTER statements for the auth schema. */
export const AUTH_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS account (
    id uuid PRIMARY KEY,
    linking_key text UNIQUE,
    role text NOT NULL,
    name text,
    lightning_address text,
    lightning_address_verified boolean NOT NULL,
    forum_laws_dismissed boolean NOT NULL,
    created_at timestamptz NOT NULL,
    rules_agreed_at timestamptz
  )`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS name text`,
  `ALTER TABLE account ALTER COLUMN linking_key DROP NOT NULL`,
  `DROP TABLE IF EXISTS auth_challenge`,
  `CREATE TABLE IF NOT EXISTS auth_session (
    token text PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES account (id),
    created_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS address_verification (
    account_id uuid PRIMARY KEY REFERENCES account (id),
    address text NOT NULL,
    nonce text NOT NULL,
    created_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS passkey_challenge (
    id text PRIMARY KEY,
    type text NOT NULL,
    challenge text NOT NULL,
    account_id uuid NULL,
    consumed boolean NOT NULL,
    created_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS passkey_credential (
    credential_id text PRIMARY KEY,
    public_key bytea NOT NULL,
    sign_count integer NOT NULL,
    account_id uuid NOT NULL REFERENCES account (id),
    created_at timestamptz NOT NULL
  )`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS nostr_pubkey text`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS nostr_nsec_ciphertext bytea`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS nostr_kek_id integer NOT NULL DEFAULT 1`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS nostr_key_custody text NOT NULL DEFAULT 'custodial'`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS nostr_key_created_at timestamptz`,
  `CREATE UNIQUE INDEX IF NOT EXISTS account_nostr_pubkey_uidx
    ON account (nostr_pubkey) WHERE nostr_pubkey IS NOT NULL`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_nostr_key_custody_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_nostr_key_custody_chk
    CHECK (nostr_key_custody IN ('custodial', 'user'))`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS forum_laws_dismissed boolean NOT NULL DEFAULT false`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS wallet_intro_seen boolean NOT NULL DEFAULT false`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS view_key text`,
  `UPDATE account SET view_key = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') WHERE view_key IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS account_view_key_uidx ON account (view_key) WHERE view_key IS NOT NULL`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS rules_agreed_at timestamptz`,
  `CREATE UNIQUE INDEX IF NOT EXISTS account_lightning_address_uidx
    ON account (lower(trim(lightning_address))) WHERE lightning_address IS NOT NULL`,
  // The legacy lightning_address column is kept as data but its value is no longer
  // written or returned; repairGiftKind reads it, and the account select reads only
  // whether it is set (hadExternalWallet). New rows default lightning_address_verified.
  `ALTER TABLE account ALTER COLUMN lightning_address_verified SET DEFAULT false`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS is_platform boolean NOT NULL DEFAULT false`,
  `CREATE UNIQUE INDEX IF NOT EXISTS account_is_platform_uidx ON account (is_platform) WHERE is_platform`,
  // Skip / profile-note columns: no FK to message here (auth migrates before message).
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS name_skipped_at timestamptz`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS lightning_address_skipped_at timestamptz`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS profile_message_id uuid`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS location text`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS notification_level text NOT NULL DEFAULT 'all'`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_notification_level_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_notification_level_chk
    CHECK (notification_level IN ('all', 'active', 'mentions', 'none'))`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS amount_unit text NOT NULL DEFAULT 'btc'`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_amount_unit_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_amount_unit_chk
    CHECK (amount_unit IN ('btc', 'fiat'))`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS locale text`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_locale_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_locale_chk
    CHECK (locale IS NULL OR locale IN ('en', 'de', 'es', 'fil'))`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS fiat text`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_fiat_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_fiat_chk
    CHECK (fiat IS NULL OR fiat IN ('CHF', 'EUR', 'USD', 'PHP'))`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS username text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS account_username_uidx
    ON account (lower(trim(username))) WHERE username IS NOT NULL AND trim(username) <> ''`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS session_refused boolean NOT NULL DEFAULT false`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS wallet_required boolean NOT NULL DEFAULT false`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS wallet_backup_seen_at timestamptz`,
  // One account may hold a login passkey plus one later seed passkey.
  `DROP INDEX IF EXISTS passkey_credential_account_uidx`,
  `UPDATE account SET role = 'initiator' WHERE lower(trim(username)) = 'pater-severin' AND role = 'moderator'`,
  `CREATE TABLE IF NOT EXISTS passkey_renew_attempt (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES account (id),
    created_at timestamptz NOT NULL,
    stage text NOT NULL,
    outcome text NOT NULL,
    error_name text,
    error_code text,
    http_status integer,
    message text,
    user_agent text,
    acknowledged_at timestamptz,
    authenticator_attachment text,
    transports text,
    aaguid text,
    prf_enabled boolean,
    prf_present boolean,
    extensions text,
    authenticator_flags integer,
    public_key_algorithm integer,
    resident_key boolean,
    hmac_secret boolean,
    cred_protect text,
    client_capabilities text,
    CONSTRAINT passkey_renew_attempt_stage_chk CHECK (stage IN ('begin', 'ceremony', 'finish')),
    CONSTRAINT passkey_renew_attempt_outcome_chk CHECK (outcome IN ('failed', 'succeeded', 'cancelled'))
  )`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS authenticator_attachment text`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS transports text`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS aaguid text`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS prf_enabled boolean`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS prf_present boolean`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS extensions text`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS authenticator_flags integer`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS public_key_algorithm integer`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS resident_key boolean`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS hmac_secret boolean`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS cred_protect text`,
  `ALTER TABLE passkey_renew_attempt ADD COLUMN IF NOT EXISTS client_capabilities text`,
  `ALTER TABLE passkey_renew_attempt DROP CONSTRAINT IF EXISTS passkey_renew_attempt_attachment_chk`,
  `ALTER TABLE passkey_renew_attempt ADD CONSTRAINT passkey_renew_attempt_attachment_chk
    CHECK (authenticator_attachment IS NULL OR authenticator_attachment IN ('platform', 'cross-platform'))`,
  `ALTER TABLE passkey_renew_attempt DROP CONSTRAINT IF EXISTS passkey_renew_attempt_aaguid_chk`,
  `ALTER TABLE passkey_renew_attempt ADD CONSTRAINT passkey_renew_attempt_aaguid_chk
    CHECK (aaguid IS NULL OR aaguid ~ '^[0-9a-f]{32}$')`,
  `ALTER TABLE passkey_renew_attempt DROP CONSTRAINT IF EXISTS passkey_renew_attempt_flags_chk`,
  `ALTER TABLE passkey_renew_attempt ADD CONSTRAINT passkey_renew_attempt_flags_chk
    CHECK (authenticator_flags IS NULL OR (authenticator_flags >= 0 AND authenticator_flags <= 255))`,
  `ALTER TABLE passkey_renew_attempt DROP CONSTRAINT IF EXISTS passkey_renew_attempt_alg_chk`,
  `ALTER TABLE passkey_renew_attempt ADD CONSTRAINT passkey_renew_attempt_alg_chk
    CHECK (public_key_algorithm IS NULL OR (public_key_algorithm >= -65536 AND public_key_algorithm <= 65535))`,
  `ALTER TABLE passkey_renew_attempt DROP CONSTRAINT IF EXISTS passkey_renew_attempt_cred_protect_chk`,
  `ALTER TABLE passkey_renew_attempt ADD CONSTRAINT passkey_renew_attempt_cred_protect_chk
    CHECK (cred_protect IS NULL OR cred_protect IN ('userVerificationOptional', 'userVerificationOptionalWithCredentialIDList', 'userVerificationRequired'))`,
  `ALTER TABLE passkey_renew_attempt DROP CONSTRAINT IF EXISTS passkey_renew_attempt_capabilities_chk`,
  `ALTER TABLE passkey_renew_attempt ADD CONSTRAINT passkey_renew_attempt_capabilities_chk
    CHECK (client_capabilities IS NULL OR (char_length(client_capabilities) <= 1200 AND client_capabilities ~ '^[A-Za-z][A-Za-z0-9]{0,40}(,[A-Za-z][A-Za-z0-9]{0,40})*$'))`,
  `CREATE INDEX IF NOT EXISTS passkey_renew_attempt_account_idx
    ON passkey_renew_attempt (account_id, created_at DESC)`,
  `ALTER TABLE passkey_challenge ADD COLUMN IF NOT EXISTS requested_name text`,
  // The staff label became a real role. Under the fixed advisory lock, migrate any
  // existing column once (promoting basis, verified, moderator, and fond), then drop it.
  `DO $staff_tag_role$
  BEGIN
    PERFORM pg_advisory_xact_lock(${STAFF_TAG_MIGRATION_LOCK});
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'account'
        AND column_name = 'staff_tag'
    ) THEN
      UPDATE account
      SET role = 'software_developer'
      WHERE staff_tag = 'software_developer'
        AND role IN ('basis', 'verified', 'moderator', 'fond');
      ALTER TABLE account DROP CONSTRAINT IF EXISTS account_staff_tag_chk;
      ALTER TABLE account DROP COLUMN staff_tag;
    END IF;
  END
  $staff_tag_role$`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS spark_pubkey text`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS spark_pubkey_verified_at timestamptz`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_spark_pubkey_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_spark_pubkey_chk
  CHECK ((spark_pubkey IS NULL OR spark_pubkey ~ '^0[23][0-9a-f]{64}$')
     AND (spark_pubkey_verified_at IS NULL OR spark_pubkey IS NOT NULL))`,
  `CREATE INDEX IF NOT EXISTS account_spark_pubkey_idx ON account (spark_pubkey) WHERE spark_pubkey IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS account_spark_pubkey_verified_uidx
  ON account (spark_pubkey) WHERE spark_pubkey_verified_at IS NOT NULL`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS notify_hearts boolean NOT NULL DEFAULT true`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS heart_sats integer NOT NULL DEFAULT 1`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_heart_sats_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_heart_sats_chk
  CHECK (heart_sats >= 1 AND heart_sats <= ${HEART_SATS_MAX})`,
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS spark_address text`,
  `ALTER TABLE account DROP CONSTRAINT IF EXISTS account_spark_address_chk`,
  `ALTER TABLE account ADD CONSTRAINT account_spark_address_chk
  CHECK (spark_address IS NULL OR (spark_pubkey IS NOT NULL AND spark_address ~ '^spark1[02-9ac-hj-np-z]{62}$'))`,
  `CREATE TABLE IF NOT EXISTS recovery_share (
    account_id uuid NOT NULL REFERENCES account (id),
    spark_pubkey text NOT NULL,
    recovery_share_ciphertext bytea NOT NULL,
    stored_at timestamptz NOT NULL,
    PRIMARY KEY (account_id, spark_pubkey),
    CONSTRAINT recovery_share_spark_pubkey_chk CHECK (spark_pubkey ~ '^0[23][0-9a-f]{64}$'),
    CONSTRAINT recovery_share_ciphertext_chk CHECK (octet_length(recovery_share_ciphertext) BETWEEN 34 AND 1024)
  )`,
  `CREATE TABLE IF NOT EXISTS pending_recovery (
    account_id uuid PRIMARY KEY REFERENCES account (id),
    old_spark_pubkey text NOT NULL,
    new_spark_pubkey text NOT NULL,
    credential_id text NOT NULL,
    public_key bytea NOT NULL,
    sign_count integer NOT NULL,
    created_at timestamptz NOT NULL,
    forwarded_at timestamptz,
    CONSTRAINT pending_recovery_keys_chk CHECK (
      old_spark_pubkey ~ '^0[23][0-9a-f]{64}$'
      AND new_spark_pubkey ~ '^0[23][0-9a-f]{64}$'
      AND old_spark_pubkey <> new_spark_pubkey),
    CONSTRAINT pending_recovery_sign_count_chk CHECK (sign_count >= 0)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS pending_recovery_new_spark_pubkey_uidx ON pending_recovery (new_spark_pubkey)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS pending_recovery_credential_id_uidx ON pending_recovery (credential_id)`,
  `CREATE TABLE IF NOT EXISTS previous_wallet (
    account_id uuid NOT NULL REFERENCES account (id),
    spark_pubkey text NOT NULL,
    spark_address text NOT NULL,
    replaced_at timestamptz NOT NULL,
    PRIMARY KEY (account_id, spark_pubkey),
    CONSTRAINT previous_wallet_spark_pubkey_chk CHECK (spark_pubkey ~ '^0[23][0-9a-f]{64}$'),
    CONSTRAINT previous_wallet_spark_address_chk CHECK (spark_address ~ '^spark1[02-9ac-hj-np-z]{62}$')
  )`,
  `CREATE INDEX IF NOT EXISTS previous_wallet_spark_pubkey_idx ON previous_wallet (spark_pubkey)`,
  // When the current wallet became current: set on verification and on a recovery
  // commit. A member can drop a previous_wallet row, so the recovery time is kept
  // here. Rows from before the column existed are backfilled once (later boots
  // find no NULL on a verified wallet and update nothing).
  `ALTER TABLE account ADD COLUMN IF NOT EXISTS spark_pubkey_current_since timestamptz`,
  `UPDATE account
     SET spark_pubkey_current_since = GREATEST(spark_pubkey_verified_at,
       (SELECT max(p.replaced_at) FROM previous_wallet p WHERE p.account_id = account.id))
   WHERE spark_pubkey_current_since IS NULL AND spark_pubkey_verified_at IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS held_share_box (
    id text PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES account (id) ON DELETE CASCADE,
    ciphertext bytea NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CONSTRAINT held_share_box_id_chk CHECK (id ~ '^[0-9a-f]{32}$'),
    CONSTRAINT held_share_box_ciphertext_chk CHECK (
      octet_length(ciphertext) BETWEEN 29 AND 1024 AND substring(ciphertext FROM 1 FOR 1) = '\\x01'::bytea)
  )`,
  `CREATE INDEX IF NOT EXISTS held_share_box_account_idx ON held_share_box (account_id)`,
  `ALTER TABLE held_share_box ADD COLUMN IF NOT EXISTS owner_account_id uuid REFERENCES account (id) ON DELETE SET NULL`,
  `CREATE INDEX IF NOT EXISTS passkey_challenge_open_account_type_idx
    ON passkey_challenge (account_id, type) WHERE consumed = false`,
  WELCOME_INVOICE_RESERVATION_SCHEMA_SQL,
];
