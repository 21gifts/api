-- Public forum messages (GET/POST /messages, GET /messages/:id/photo,
-- GET /messages/:id/video.*, POST /messages/:id/invoice). Author display name
-- is snapshotted at post time. Indexed newest-first for listLatest; listFeed
-- keyset pages use message_feed_created_idx (created_at, id) and
-- message_feed_popular_idx (sats, created_at, id). Nostr
-- columns are filled by the worker (event_id, signed JSON, publish state,
-- sats). Optional photo (bytea) + photo_content_type; list queries must not
-- SELECT the photo column — use (photo IS NOT NULL) AS has_photo only.
-- Optional video_content_type; bytes on disk under MEDIA_DIR (not bytea).
-- ALTER ADD COLUMN IF NOT EXISTS keeps existing databases additive.
-- On every boot, migrateMessageSchema runs an idempotent repair unwrapping
-- nostr_event values stored as jsonb string scalars; it matches no rows once
-- complete. The repair is skipped until the db_change audit trigger is attached
-- and retried on the next boot. A value that cannot be parsed is skipped with a
-- warning instead of failing the migration. The statement lives in the store's
-- MESSAGE_SCHEMA_SQL array, not in this file.
-- Top-level notes may store place_lat, place_lng, place_label, place_street,
-- place_house_number, place_postal_code, place_city, and place_country (all
-- five address columns or none).
-- Top-level shop notes may store shop_account_id (not the note author).

CREATE TABLE IF NOT EXISTS message (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES account (id),
  name text NOT NULL,
  text text NOT NULL,
  photo bytea,
  photo_content_type text,
  photo_taken_at text,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS message_created_at_idx ON message (created_at DESC, id DESC);
ALTER TABLE message ADD COLUMN IF NOT EXISTS event_id text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_publish_state text NOT NULL DEFAULT 'pending';
ALTER TABLE message ADD COLUMN IF NOT EXISTS sats bigint NOT NULL DEFAULT 0;
ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_usd numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_chf numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_eur numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS fiat_php numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_event jsonb;
ALTER TABLE message ADD COLUMN IF NOT EXISTS claimed_until timestamptz;
ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_first_attempt_at timestamptz;
ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_publish_epoch text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS nostr_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE message ADD COLUMN IF NOT EXISTS photo bytea;
ALTER TABLE message ADD COLUMN IF NOT EXISTS photo_content_type text;
-- Video MIME only; bytes live on disk under MEDIA_DIR (not bytea).
ALTER TABLE message ADD COLUMN IF NOT EXISTS video_content_type text;
CREATE UNIQUE INDEX IF NOT EXISTS message_event_id_uidx ON message (event_id) WHERE event_id IS NOT NULL;
ALTER TABLE message ADD COLUMN IF NOT EXISTS parent_id uuid REFERENCES message (id);
ALTER TABLE message ADD COLUMN IF NOT EXISTS author_pubkey text;
ALTER TABLE message ALTER COLUMN account_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS message_parent_id_idx ON message (parent_id, created_at ASC, id ASC);
CREATE TABLE IF NOT EXISTS nostr_zap_receipt (
  event_id text PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES message (id),
  sats bigint NOT NULL
);
ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS payer_account_id uuid;
ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS payer_pubkey text;
ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS zap_request_id text;
ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS gift_reply_id uuid REFERENCES message (id);
ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS comment text NOT NULL DEFAULT '';
ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS recorded_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS nostr_zap_receipt_request_uidx
  ON nostr_zap_receipt (zap_request_id) WHERE zap_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS nostr_zap_receipt_gift_reply_id_uidx ON nostr_zap_receipt (gift_reply_id) WHERE gift_reply_id IS NOT NULL;

-- A verified zap permanently entitles an external pubkey to visible replies.
CREATE TABLE IF NOT EXISTS nostr_zapper (
  pubkey text PRIMARY KEY,
  receipt_event_id text NOT NULL,
  created_at timestamptz NOT NULL
);

-- Staff kill switch for external identities. No FK: audit rows outlive messages.
CREATE TABLE IF NOT EXISTS nostr_blocked_pubkey (
  pubkey text PRIMARY KEY,
  blocked_at timestamptz NOT NULL,
  blocked_by uuid NOT NULL,
  message_id uuid NOT NULL
);

-- Payment-hash ownership tombstones intentionally outlive message deletion.
-- No message foreign key: deleting and restoring a message must not reopen a payment.
CREATE TABLE IF NOT EXISTS nostr_zap_payment (
  payment_hash text PRIMARY KEY,
  receipt_event_id text NOT NULL,
  created_at timestamptz NOT NULL
);

-- Invoice attempts from POST /messages/:id/invoice (success and failure).
-- No FK on message_id so not_found attempts still persist.
CREATE TABLE IF NOT EXISTS message_invoice (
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
);
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS lnurl_response jsonb;
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS conversation_id uuid;
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS conversation_message_id uuid;
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_pinned boolean NOT NULL DEFAULT false;
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_usd numeric(20, 2);
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_chf numeric(20, 2);
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_eur numeric(20, 2);
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_php numeric(20, 2);
CREATE INDEX IF NOT EXISTS message_invoice_created_at_idx
  ON message_invoice (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS message_invoice_message_id_idx
  ON message_invoice (message_id, created_at DESC);
-- A giver-day part description is reserved once. Expired attempts receive a
-- new part index, so the same marker is never minted twice.
CREATE UNIQUE INDEX IF NOT EXISTS message_invoice_repayment_part_description_uidx
  ON message_invoice (message_id, description)
  WHERE result = 'ok' AND description LIKE 'repayp:%';

-- Cached DeepL output per message and UI locale. source_sha256 is SHA-256 of
-- the stored `message.text` so an edit invalidates the row. ON DELETE CASCADE
-- with the parent note. First writer for a hash wins.
CREATE TABLE IF NOT EXISTS message_translation (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  target_lang text NOT NULL,
  source_sha256 text NOT NULL,
  translated_text text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (message_id, target_lang)
);

-- kind:9735 ingest decisions (indexed or rejected) for operator debug.
CREATE TABLE IF NOT EXISTS nostr_zap_ingest (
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
);
ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_usd numeric(20, 2);
ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_chf numeric(20, 2);
ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_eur numeric(20, 2);
ALTER TABLE nostr_zap_ingest ADD COLUMN IF NOT EXISTS fiat_php numeric(20, 2);
CREATE INDEX IF NOT EXISTS nostr_zap_ingest_receipt_id_idx
  ON nostr_zap_ingest (receipt_id);
CREATE INDEX IF NOT EXISTS nostr_zap_ingest_created_at_idx
  ON nostr_zap_ingest (created_at DESC, id DESC);

-- Profile note FK (account.profile_message_id is added in AUTH_SCHEMA_SQL without FK).
ALTER TABLE account DROP CONSTRAINT IF EXISTS account_profile_message_id_fkey;
ALTER TABLE account ADD CONSTRAINT account_profile_message_id_fkey
  FOREIGN KEY (profile_message_id) REFERENCES message (id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS account_profile_message_uidx
  ON account (profile_message_id) WHERE profile_message_id IS NOT NULL;

-- Soft-hide stamps (HTTP DELETE /messages/:id). No FK on deleted_by.
ALTER TABLE message ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE message ADD COLUMN IF NOT EXISTS deleted_by uuid;
CREATE INDEX IF NOT EXISTS message_feed_created_idx ON message (created_at DESC, id DESC) WHERE parent_id IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS message_feed_popular_idx ON message (sats DESC, created_at DESC, id DESC) WHERE parent_id IS NULL AND deleted_at IS NULL AND sats > 0;
-- message_shop_candidate_idx and message_shop_directory_idx are created by migrateShopIdentitySchema; see shop_identity.sql.
-- External author lists match on the lowercased pubkey. After deleted_at exists.
CREATE INDEX IF NOT EXISTS message_external_author_idx
  ON message (lower(author_pubkey), created_at DESC, id DESC)
  WHERE account_id IS NULL AND deleted_at IS NULL AND author_pubkey IS NOT NULL;
CREATE INDEX IF NOT EXISTS message_nostr_event_unrepaired_idx
  ON message (id)
  WHERE nostr_event IS NOT NULL AND jsonb_typeof(nostr_event) = 'string';

-- Live media dedupe fingerprint (photo/video POST collapse). Not selected on list/get.
ALTER TABLE message ADD COLUMN IF NOT EXISTS content_fp text;

-- Backfill live photo-only rows. CREATE EXTENSION ensures pgcrypto (digest)
-- is available here even when db_change has not run yet.
-- Do not hash poster-on-video rows; those stay content_fp null (runtime
-- fingerprints video bytes, not the poster). On-disk videos have no bytea.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
-- A later photo can still have a null content_fp. Filling it while the
-- unique indexes exist aborts before duplicate salting, so drop them
-- first. The CREATE UNIQUE INDEX statements below recreate them.
DROP INDEX IF EXISTS message_live_top_content_fp_uidx;
DROP INDEX IF EXISTS message_live_reply_content_fp_uidx;
UPDATE message
SET content_fp = encode(
  digest(
    convert_to(text, 'UTF8') || decode('00', 'hex') || digest(photo, 'sha256'),
    'sha256'
  ),
  'hex'
)
WHERE photo IS NOT NULL AND content_fp IS NULL AND video_content_type IS NULL;

-- Salt extra live duplicates so the unique index can be created (keep oldest).
WITH ranked AS (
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
WHERE message.id = ranked.id AND ranked.rn > 1;

WITH ranked AS (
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
WHERE message.id = ranked.id AND ranked.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS message_live_top_content_fp_uidx
  ON message (account_id, content_fp)
  WHERE deleted_at IS NULL AND parent_id IS NULL
    AND account_id IS NOT NULL AND content_fp IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS message_live_reply_content_fp_uidx
  ON message (account_id, parent_id, content_fp)
  WHERE deleted_at IS NULL AND parent_id IS NOT NULL
    AND account_id IS NOT NULL AND content_fp IS NOT NULL;

-- Extra stills only (indices 1–9). Photo 0 stays on message.photo.
-- List queries never SELECT extra bytes.
CREATE TABLE IF NOT EXISTS message_extra_photo (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  idx smallint NOT NULL,
  photo bytea NOT NULL,
  photo_content_type text NOT NULL,
  photo_taken_at text,
  PRIMARY KEY (message_id, idx),
  CONSTRAINT message_extra_photo_idx_range CHECK (idx >= 1 AND idx <= 9)
);

-- Optional whole-sat ask on top-level notes; null means no goal.
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_sats bigint;
-- Civil capture time as text, not timestamptz, not converted to UTC; null when no still or no usable time.
ALTER TABLE message ADD COLUMN IF NOT EXISTS photo_taken_at text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS video_taken_at text;
ALTER TABLE message_extra_photo ADD COLUMN IF NOT EXISTS photo_taken_at text;
-- Optional map pin on a top-level note is place_lat / place_lng / place_label
-- (null lat or lng means no pin; label is not a Nostr hashtag).
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lat double precision;
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lng double precision;
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_label text;
-- Optional 21.gifts account on a top-level shop note. Not the author.
ALTER TABLE message ADD COLUMN IF NOT EXISTS shop_account_id uuid REFERENCES account (id) ON DELETE SET NULL;
-- Frozen ask: currency, numeric amount, and typed amount text. A BTC ask prices all four fiat columns from the spot. A fiat ask stores the typed currency at two decimals and prices the other three from that spot. All null when there is no currency ask.
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_currency text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_amount numeric(20, 8);
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_amount_text text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_usd numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_chf numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_eur numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_fiat_php numeric(20, 2);
DO $message_goal_currency$
BEGIN
  ALTER TABLE message DROP CONSTRAINT IF EXISTS message_goal_currency_check;
  ALTER TABLE message ADD CONSTRAINT message_goal_currency_check
    CHECK (goal_currency IS NULL OR goal_currency IN ('BTC','USD','CHF','EUR','PHP'));
END
$message_goal_currency$;
-- Optional repayment obligation on a top-level ask; SQL NULL or true only.
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_repayable boolean;
-- Optional agreed repayment term in whole days on a repayable ask; SQL NULL or 1..3650.
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_term_days integer;
-- Set once, when the ask is first reached: a fiat ask when the collected fiat
-- in its currency reaches ROUND(goal_amount, 2) (sats do not count), any
-- other ask when collected sats reach goal_sats. Null until then.
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_funded_at timestamptz;
-- Set once when the author ends collecting. Null until then; a close is final.
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_closed_at timestamptz;
-- True only when an early fiat close froze per-giver debt cents.
ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_debt_frozen boolean NOT NULL DEFAULT false;
-- Runs on every boot. Asks already reached but still unstamped start their
-- term now, before receipt times are filled. Only rows with goal_funded_at
-- IS NULL are written; a stored goal_funded_at is never rewritten.
UPDATE message
SET goal_funded_at = now()
WHERE goal_repayable IS TRUE
  AND goal_funded_at IS NULL
  AND (CASE
         WHEN goal_currency IN ('USD','CHF','EUR','PHP') AND goal_amount IS NOT NULL
         THEN ROUND(goal_amount, 2) > 0
          AND (CASE goal_currency
                 WHEN 'USD' THEN COALESCE(fiat_usd, 0)
                 WHEN 'CHF' THEN COALESCE(fiat_chf, 0)
                 WHEN 'EUR' THEN COALESCE(fiat_eur, 0)
                 ELSE COALESCE(fiat_php, 0)
               END) >= ROUND(goal_amount, 2)
         ELSE goal_sats IS NOT NULL AND goal_sats > 0 AND sats >= goal_sats
       END);
-- recorded_at is added above. This backfill runs only after goal_funded_at exists.
UPDATE nostr_zap_receipt AS r
SET recorded_at = COALESCE(m.goal_funded_at, now())
FROM message AS m
WHERE r.message_id = m.id AND r.recorded_at IS NULL;
-- One stored giver share. Paying it does not increase message.sats.
CREATE TABLE IF NOT EXISTS message_repayment (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  day_index integer NOT NULL,
  recipient_account_id uuid NOT NULL,
  due_sats bigint NOT NULL,
  paid_at timestamptz NOT NULL,
  PRIMARY KEY (message_id, day_index, recipient_account_id)
);
-- One settled part of a giver-day share. Units are sats for BTC loans and
-- cents for fiat loans. Sats is the exact amount the part was billed for.
-- Part-based shares stay exclusively in this table, including when complete.
CREATE TABLE IF NOT EXISTS message_repayment_part (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  day_index integer NOT NULL,
  recipient_account_id uuid NOT NULL,
  part_index integer NOT NULL,
  units bigint NOT NULL CHECK (units > 0),
  sats bigint NOT NULL CHECK (sats >= 0),
  paid_at timestamptz NOT NULL,
  PRIMARY KEY (message_id, day_index, recipient_account_id, part_index)
);
-- Per-giver cents frozen only when a fiat loan is closed before filling. Loans
-- that filled on their own continue to use their payment-time snapshots.
CREATE TABLE IF NOT EXISTS message_credit_payer_snapshot (
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency IN ('USD','CHF','EUR','PHP')),
  units bigint NOT NULL CHECK (units >= 0),
  PRIMARY KEY (message_id, account_id)
);
DO $message_goal_repayable$
BEGIN
  ALTER TABLE message DROP CONSTRAINT IF EXISTS message_goal_repayable_chk;
  ALTER TABLE message ADD CONSTRAINT message_goal_repayable_chk
    CHECK (goal_repayable IS NOT TRUE OR (parent_id IS NULL AND goal_sats IS NOT NULL));
END
$message_goal_repayable$;
DO $message_goal_term_days$
BEGIN
  ALTER TABLE message DROP CONSTRAINT IF EXISTS message_goal_term_days_chk;
  ALTER TABLE message ADD CONSTRAINT message_goal_term_days_chk
    CHECK (goal_term_days IS NULL OR (goal_repayable IS TRUE AND goal_term_days BETWEEN 1 AND 3650));
END
$message_goal_term_days$;
-- Staff history of a shop note. Text, place, and shop account only.
CREATE TABLE IF NOT EXISTS message_edit (
  id uuid PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  field text NOT NULL,
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  CONSTRAINT message_edit_field_chk CHECK (field IN ('text', 'place', 'shop_account'))
);
CREATE INDEX IF NOT EXISTS message_edit_message_created_idx
  ON message_edit (message_id, created_at DESC, id DESC);
-- Later receipts on a reply. Boot repair moves nostr_zap_receipt sums off reply
-- sats onto received_sats; it does not read message_invoice, so historical
-- spend-proof credits that never became a nostr_zap_receipt stay inside reply sats.
ALTER TABLE message ADD COLUMN IF NOT EXISTS received_sats bigint;
ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_usd numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_chf numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_eur numeric(20, 2);
ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_php numeric(20, 2);
UPDATE message AS m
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
WHERE m.id = src.id AND m.parent_id IS NOT NULL AND m.received_sats IS NULL;
UPDATE message SET received_sats = 0 WHERE received_sats IS NULL;
ALTER TABLE message ALTER COLUMN received_sats SET DEFAULT 0;
ALTER TABLE message ALTER COLUMN received_sats SET NOT NULL;
-- Free first post: set only on the note a member posted without the fee
-- because it was their first top-level note. At most one per account, so two
-- concurrent first posts cannot both be stored free.
ALTER TABLE message ADD COLUMN IF NOT EXISTS first_post_free boolean;
CREATE UNIQUE INDEX IF NOT EXISTS message_first_post_free_uidx
  ON message (account_id)
  WHERE first_post_free IS TRUE;

-- Wallet reports classify every payment by its hash (findOkInvoiceByPaymentHash).
CREATE INDEX IF NOT EXISTS message_invoice_ok_payment_hash_idx
  ON message_invoice (payment_hash, created_at DESC, id DESC)
  WHERE result = 'ok';
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS heart boolean NOT NULL DEFAULT false;
-- true: POST /messages/:id/invoice checked the pinned amounts against a fresh
-- stored spot (or pinned them itself at that spot) when it minted the row.
-- NULL = unchecked: every row minted before the release that added this
-- column (no backfill, in every environment, including rows a develop
-- environment had already checked). false = unchecked too: a later row the
-- server did not check (unpinned, or a conversation invoice).
ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_spot_checked boolean;
-- Structured postal address on a pin; all five columns or none.
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_street text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_house_number text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_postal_code text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_city text;
ALTER TABLE message ADD COLUMN IF NOT EXISTS place_country text;
DO $message_place_address$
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
$message_place_address$;
