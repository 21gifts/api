-- Append-only row-change log of the real changes, each stored once (owner
-- decision 2026-12-06, CONCEPT.md decision log). AFTER INSERT/UPDATE/DELETE
-- triggers on every public table (except db_change) write redacted
-- before/after JSON, with two named exceptions:
-- 1. Log tables are stored once: an INSERT into api_log, diagnostic_event, or
--    wallet_balance_snapshot is not copied, because the row persists unchanged
--    in its own table (db_change_insert_stored_once). UPDATE and DELETE on them
--    stay logged with full before/after.
-- 2. Operational columns: an UPDATE whose changed columns (compared on the raw
--    images before redaction, like the no-op check) are all operational columns
--    of its table writes no row (db_change_operational_columns, one reviewed
--    list: a worker lease, a poll schedule, or a "last seen by our poller"
--    time). An UPDATE that changes any other column is logged in full,
--    operational columns included.
-- migrateDbChangeSchema can start the one-time cleanup of the stored history
-- (compactDbChangeHistory in src/lib/db-change.ts): the same two rules applied
-- to the rows already stored (a log-table INSERT row only while its source row
-- exists), plus the repeated sets and clears of nostr_zap_receipt.payer_account_id
-- of 2026-09-14 to 2026-11-10 (only for a receipt whose sets and clears all
-- involve one account) except the first and last per receipt, by copying
-- the kept rows into a new table and swapping it in. It is the only code that
-- removes rows. Secret
-- columns token, challenge, nostr_nsec_ciphertext, viewer_mnemonic_ciphertext,
-- nsec_ciphertext (nostr_retired_key), mnemonic_ciphertext
-- (spark_viewer_retired_key), nonce, view_key, endpoint,
-- p256dh, auth, delivered_endpoints, skip_endpoints, session_token,
-- recovery_share_ciphertext, and ciphertext (held_share_box) are stored as
-- SHA-256 hex; other columns including
-- name stay plaintext. On UPDATE, every bytea column (found via pg_attribute on TG_RELID)
-- whose value is unchanged and was not hashed by db_change_redact is stored in
-- both before and after as an object with unchanged true, sha256 as the hex
-- digest of the column text, and bytes as the octet_length of that text.
-- INSERT, DELETE and the UPDATE that changes the bytes keep the full value, so
-- any row state is reconstructable by chaining to the latest earlier full image.
-- Secret columns keep their sha256 hash. The no-op comparison still happens on
-- the raw images before redaction. The log itself
-- rejects UPDATE, DELETE, and TRUNCATE at runtime. migrateDbChangeSchema drops
-- that trigger once to hash view_key values that still match a live
-- account.view_key, then recreates it. Non-matching rows stay unchanged.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS db_change (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  txid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  table_name text NOT NULL,
  op text NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
  before jsonb,
  after jsonb
);

CREATE INDEX IF NOT EXISTS db_change_at_idx ON db_change (at);

CREATE INDEX IF NOT EXISTS db_change_table_at_idx ON db_change (table_name, at);

CREATE OR REPLACE FUNCTION db_change_redact(j jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $dbch$
DECLARE
  k text;
  outj jsonb := j;
BEGIN
  IF j IS NULL THEN
    RETURN NULL;
  END IF;
  FOREACH k IN ARRAY ARRAY['token', 'challenge', 'nostr_nsec_ciphertext', 'viewer_mnemonic_ciphertext', 'nsec_ciphertext', 'mnemonic_ciphertext', 'nonce', 'view_key', 'endpoint', 'p256dh', 'auth', 'delivered_endpoints', 'skip_endpoints', 'session_token', 'recovery_share_ciphertext', 'ciphertext', 'v2_quote_key']
  LOOP
    IF outj ? k AND jsonb_typeof(outj -> k) IS DISTINCT FROM 'null' THEN
      outj := jsonb_set(
        outj,
        ARRAY[k],
        to_jsonb(encode(digest(convert_to(outj ->> k, 'UTF8'), 'sha256'), 'hex'))
      );
    END IF;
  END LOOP;
  RETURN outj;
END;
$dbch$;

CREATE OR REPLACE FUNCTION db_change_insert_stored_once(t text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $dbch$
  -- Log tables: each row already persists unchanged in its own table, so its
  -- INSERT is not copied. UPDATE and DELETE on them stay logged in full.
  SELECT t IN ('api_log', 'diagnostic_event', 'wallet_balance_snapshot')
$dbch$;

CREATE OR REPLACE FUNCTION db_change_operational_columns(t text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $dbch$
  -- The reviewed list of operational columns: a worker lease, a poll
  -- schedule, or a "last seen by our poller" time that no route returns as
  -- history and no code reads back from db_change. NULL: none.
  SELECT CASE t
    WHEN 'shop_payment' THEN ARRAY['next_settle_at', 'next_history_at']
    WHEN 'wallet_transfer' THEN ARRAY['last_seen_at']
    WHEN 'push_outbox' THEN ARRAY['claimed_until']
    WHEN 'message' THEN ARRAY['claimed_until']
    WHEN 'conversation_message' THEN ARRAY['claimed_until']
    WHEN 'shop_identity' THEN ARRAY['ocp_place_claimed_until', 'ocp_place_claim', 'ocp_photos_claimed_until', 'ocp_photos_claim']
  END
$dbch$;

CREATE OR REPLACE FUNCTION db_change_changed_columns(b jsonb, a jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $dbch$
  SELECT COALESCE(array_agg(keys.k ORDER BY keys.k), ARRAY[]::text[])
  FROM (SELECT jsonb_object_keys(b) AS k UNION SELECT jsonb_object_keys(a)) AS keys
  WHERE b -> keys.k IS DISTINCT FROM a -> keys.k
$dbch$;

CREATE OR REPLACE FUNCTION db_change_operational_only(t text, b jsonb, a jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $dbch$
  -- True when at least one column changed and every changed column is an
  -- operational column of table t.
  SELECT CASE
    WHEN db_change_operational_columns(t) IS NULL
      OR jsonb_typeof(b) IS DISTINCT FROM 'object'
      OR jsonb_typeof(a) IS DISTINCT FROM 'object' THEN false
    ELSE (
      SELECT cardinality(c.changed) > 0 AND c.changed <@ db_change_operational_columns(t)
      FROM (SELECT db_change_changed_columns(b, a) AS changed) AS c
    )
  END
$dbch$;

CREATE OR REPLACE FUNCTION log_db_change() RETURNS trigger
LANGUAGE plpgsql AS $dbch$
DECLARE
  rawold jsonb;
  rawnew jsonb;
  beforej jsonb;
  afterj jsonb;
  k text;
  ref jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF db_change_insert_stored_once(TG_TABLE_NAME) THEN
      RETURN NEW;
    END IF;
    INSERT INTO db_change (table_name, op, before, after)
      VALUES (TG_TABLE_NAME, 'INSERT', NULL, db_change_redact(to_jsonb(NEW)));
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    rawold := to_jsonb(OLD);
    rawnew := to_jsonb(NEW);
    IF rawold IS NOT DISTINCT FROM rawnew THEN
      RETURN NEW;
    END IF;
    -- Compared on the raw images, before redaction, like the no-op check.
    IF db_change_operational_only(TG_TABLE_NAME, rawold, rawnew) THEN
      RETURN NEW;
    END IF;
    beforej := db_change_redact(rawold);
    afterj := db_change_redact(rawnew);
    -- A bytea column whose value did not change is logged once, on the
    -- INSERT/UPDATE/DELETE that carries a different value. In between, both
    -- images hold {unchanged, sha256, bytes} so the row stays reconstructable
    -- by chaining. Columns db_change_redact hashed keep their hash.
    FOR k IN
      SELECT a.attname::text
      FROM pg_attribute a
      WHERE a.attrelid = TG_RELID
        AND a.atttypid = 'bytea'::regtype
        AND a.attnum > 0
        AND NOT a.attisdropped
    LOOP
      IF jsonb_typeof(rawold -> k) = 'string'
         AND rawold -> k = rawnew -> k
         AND beforej -> k = rawold -> k THEN
        ref := jsonb_build_object(
          'unchanged', true,
          'sha256', encode(digest(convert_to(rawold ->> k, 'UTF8'), 'sha256'), 'hex'),
          'bytes', octet_length(rawold ->> k)
        );
        beforej := jsonb_set(beforej, ARRAY[k], ref);
        afterj := jsonb_set(afterj, ARRAY[k], ref);
      END IF;
    END LOOP;
    INSERT INTO db_change (table_name, op, before, after)
      VALUES (TG_TABLE_NAME, 'UPDATE', beforej, afterj);
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO db_change (table_name, op, before, after)
      VALUES (TG_TABLE_NAME, 'DELETE', db_change_redact(to_jsonb(OLD)), NULL);
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$dbch$;

CREATE OR REPLACE FUNCTION db_change_immutable() RETURNS trigger
LANGUAGE plpgsql AS $dbch$
BEGIN
  RAISE EXCEPTION 'db_change is append-only';
END;
$dbch$;

DO $guard$
BEGIN
  DROP TRIGGER IF EXISTS db_change_immutable ON db_change;
  UPDATE db_change AS d
  SET after = jsonb_set(
    d.after,
    '{view_key}',
    to_jsonb(encode(digest(convert_to(d.after ->> 'view_key', 'UTF8'), 'sha256'), 'hex'))
  )
  WHERE d.table_name = 'account'
    AND d.after ? 'view_key'
    AND jsonb_typeof(d.after -> 'view_key') IS DISTINCT FROM 'null'
    AND EXISTS (
      SELECT 1 FROM account a
      WHERE a.view_key IS NOT NULL AND a.view_key = d.after ->> 'view_key'
    );
  UPDATE db_change AS d
  SET before = jsonb_set(
    d.before,
    '{view_key}',
    to_jsonb(encode(digest(convert_to(d.before ->> 'view_key', 'UTF8'), 'sha256'), 'hex'))
  )
  WHERE d.table_name = 'account'
    AND d.before ? 'view_key'
    AND jsonb_typeof(d.before -> 'view_key') IS DISTINCT FROM 'null'
    AND EXISTS (
      SELECT 1 FROM account a
      WHERE a.view_key IS NOT NULL AND a.view_key = d.before ->> 'view_key'
    );
  CREATE TRIGGER db_change_immutable BEFORE UPDATE OR DELETE ON db_change FOR EACH ROW EXECUTE PROCEDURE db_change_immutable();
  DROP TRIGGER IF EXISTS db_change_no_truncate ON db_change;
  CREATE TRIGGER db_change_no_truncate BEFORE TRUNCATE ON db_change FOR EACH STATEMENT EXECUTE PROCEDURE db_change_immutable();
END;
$guard$;

DO $attach$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'db_change'
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_db_change ON %I', r.tablename);
    EXECUTE format('CREATE TRIGGER trg_db_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE PROCEDURE log_db_change()', r.tablename);
  END LOOP;
END;
$attach$;
