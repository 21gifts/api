/**
 * Append-only Postgres row-change log (`db_change`) and its migrate.
 *
 * On UPDATE, every bytea column (found via `pg_attribute` on `TG_RELID`) whose
 * value is unchanged and was not hashed by `db_change_redact` is stored in both
 * `before` and `after` as an object with `unchanged` true, `sha256` as the hex
 * digest of the column text, and `bytes` as the `octet_length` of that text.
 * INSERT, DELETE, and the UPDATE that changes the bytes keep the full value, so
 * any row state is reconstructable by chaining to the latest earlier full image.
 * Secret columns keep their sha256 hash. The no-op comparison still happens on
 * the raw images before redaction.
 *
 * Only real changes are logged, once (owner decision 2026-12-06): an INSERT
 * into a log table (`api_log`, `diagnostic_event`, `wallet_balance_snapshot`)
 * is not copied, and an UPDATE whose changed columns are all operational
 * columns of its table (`db_change_operational_columns`) writes no row.
 */

import { sqlState, type SqlClient } from '@/lib/auth/sql';
import { logEvent } from '@/lib/log';

/** Idempotent SQL for the append-only change log (DDL, the stored-once and operational-column rules, the `log_db_change` trigger body that on UPDATE stores an unchanged and unredacted bytea column as a `{unchanged, sha256, bytes}` reference instead of the full value, and the one-time live `view_key` rewrite; matches `docs/schema/db_change.sql`). */
export const DB_CHANGE_SCHEMA_SQL: readonly string[] = [
  `CREATE EXTENSION IF NOT EXISTS pgcrypto;`,
  `CREATE TABLE IF NOT EXISTS db_change (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  txid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  table_name text NOT NULL,
  op text NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
  before jsonb,
  after jsonb
);`,
  `CREATE INDEX IF NOT EXISTS db_change_at_idx ON db_change (at);`,
  `CREATE INDEX IF NOT EXISTS db_change_table_at_idx ON db_change (table_name, at);`,
  `CREATE OR REPLACE FUNCTION db_change_redact(j jsonb) RETURNS jsonb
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
$dbch$;`,
  `CREATE OR REPLACE FUNCTION db_change_insert_stored_once(t text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $dbch$
  -- Log tables: each row already persists unchanged in its own table, so its
  -- INSERT is not copied. UPDATE and DELETE on them stay logged in full.
  SELECT t IN ('api_log', 'diagnostic_event', 'wallet_balance_snapshot')
$dbch$;`,
  `CREATE OR REPLACE FUNCTION db_change_operational_columns(t text) RETURNS text[]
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
$dbch$;`,
  `CREATE OR REPLACE FUNCTION db_change_changed_columns(b jsonb, a jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $dbch$
  SELECT COALESCE(array_agg(keys.k ORDER BY keys.k), ARRAY[]::text[])
  FROM (SELECT jsonb_object_keys(b) AS k UNION SELECT jsonb_object_keys(a)) AS keys
  WHERE b -> keys.k IS DISTINCT FROM a -> keys.k
$dbch$;`,
  `CREATE OR REPLACE FUNCTION db_change_operational_only(t text, b jsonb, a jsonb) RETURNS boolean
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
$dbch$;`,
  `CREATE OR REPLACE FUNCTION log_db_change() RETURNS trigger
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
$dbch$;`,
  `CREATE OR REPLACE FUNCTION db_change_immutable() RETURNS trigger
LANGUAGE plpgsql AS $dbch$
BEGIN
  RAISE EXCEPTION 'db_change is append-only';
END;
$dbch$;`,
  `DO $guard$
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
$guard$;`,
  `DO $attach$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'db_change'
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_db_change ON %I', r.tablename);
    EXECUTE format('CREATE TRIGGER trg_db_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE PROCEDURE log_db_change()', r.tablename);
  END LOOP;
END;
$attach$;`,
];

/**
 * Apply {@link DB_CHANGE_SCHEMA_SQL} in order. Idempotent. With
 * `compactHistory`, it then starts {@link compactDbChangeHistory} in the
 * background (not awaited, so the boot goes on and the application keeps
 * writing while the history is copied) and logs its outcome.
 *
 * @param sql - Parameter-bound SQL client.
 * @param options - `compactHistory: true` starts the one-time history cleanup.
 * @returns Resolves when every statement has executed.
 */
export async function migrateDbChangeSchema(
  sql: SqlClient,
  options: { compactHistory?: boolean } = {},
): Promise<void> {
  for (const statement of DB_CHANGE_SCHEMA_SQL) {
    await sql.execute(statement);
  }
  if (options.compactHistory === true) {
    void compactDbChangeHistory(sql).then(logCompaction, (error: unknown) => {
      // Name and SQLSTATE only: a Postgres message can embed row values.
      const state = sqlState(error);
      logEvent('db_change.compaction.failed', {
        reason: error instanceof Error ? error.name : 'unknown',
        ...(state === null ? {} : { sqlState: state }),
      });
    });
  }
}

/**
 * Boot lock of the history cleanup. {@link compactDbChangeHistory} holds
 * ACCESS SHARE locks that writers pass, but the boot DDL of a process
 * (`ALTER TABLE`, `DROP TRIGGER`) would wait for them, and every write would
 * then queue behind that DDL. So a SQL boot holds the cleanup's advisory key
 * in shared mode from right after the auth store opens until
 * `migrateDbChangeSchema` has run (later DDL such as `repairGiftKind` touches
 * no table the cleanup reads), and the cleanup takes the same key exclusively
 * for its whole transaction: the cleanup never runs while a boot runs these
 * migrations, and no boot runs them while it runs. The shared lock lives in a transaction of its own that stays open on
 * one connection until the returned function is called.
 *
 * @param sql - Parameter-bound SQL client; without `transaction` nothing is locked.
 * @returns A function that commits the lock transaction (releasing the key).
 * @throws Propagates a failure of the lock transaction before the key is held.
 */
export async function holdDbChangeBootLock(sql: SqlClient): Promise<() => Promise<void>> {
  if (sql.transaction === undefined) {
    return async () => undefined;
  }
  let acquired!: () => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    acquired = resolve;
    failed = reject;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = sql.transaction(async (tx) => {
    const free = single(
      await tx.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock_shared($1) AS ok', [
        COMPACTION_LOCK_KEY,
      ]),
    );
    if (!free.ok) {
      logEvent('db_change.compaction.boot_waits');
      await tx.query('SELECT pg_advisory_xact_lock_shared($1)', [COMPACTION_LOCK_KEY]);
    }
    acquired();
    await released;
  });
  done.catch(failed);
  await ready;
  return async () => {
    release();
    await done;
  };
}

/** Table comment that marks a `db_change` whose history was cleaned once. */
export const DB_CHANGE_COMPACTED_MARKER = 'db_change history compacted v1';
/**
 * Table comment set, in its own committed statement, right before the copy
 * starts. A run that does not finish (failure, restart) leaves it, and no boot
 * starts the copy again on its own: an operator removes the comment
 * (`COMMENT ON TABLE db_change IS NULL`) once there is free space again.
 */
export const DB_CHANGE_COMPACTION_ATTEMPT_MARKER = 'db_change history compaction attempted v1';

/** Advisory lock key of the cleanup, so two processes never run it at once. */
const COMPACTION_LOCK_KEY = 2_112_026_120_601;
/** Ids per copy batch. */
const COMPACTION_BATCH_IDS = 50_000;
/** Longest wait for the transactions that may still hold an id at or below the cut. */
const COMPACTION_SETTLE_WAIT_MS = 120_000;
/** Attempts to take the exclusive lock, each bounded by `lock_timeout` 2 s. */
const COMPACTION_LOCK_ATTEMPTS = 30;
/** Log tables whose INSERT rows are removed while their source row still exists (key `id`, uuid). */
const STORED_ONCE_TABLES = ['api_log', 'diagnostic_event', 'wallet_balance_snapshot'] as const;
/** The window of the `nostr_zap_receipt.payer_account_id` flips, UTC, end exclusive. */
const ZAP_FLIP_FROM = '2026-09-14T00:00:00Z';
const ZAP_FLIP_UNTIL = '2026-11-11T00:00:00Z';
const UUID_TEXT = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
/** Largest bigint: the open upper bound of the rows written after the cut. */
const MAX_ID = '9223372036854775807';

/** Counts of one `(table_name, op)` class of the cleanup. */
export interface DbChangeCompactionClass {
  tableName: string;
  op: string;
  /** Rows of the class in the old table. */
  before: number;
  /** Rows copied into the new table. */
  kept: number;
  /** Rows the rules of the cleanup removed. */
  removed: number;
}

/** Outcome of {@link compactDbChangeHistory}. */
export interface DbChangeCompactionResult {
  /**
   * `compacted`: the table was swapped. `already`: the done marker is set
   * (read first from one catalog value, or again inside the transaction after
   * another cleanup finished). `attempted`: an earlier run started the copy
   * and did not finish (read the same two ways); nothing is done until an
   * operator clears the attempt marker. `unavailable`: the client has no
   * transactions. `waiting` without a marker (a later boot runs the cleanup
   * again): older writers did not end in time, a blocked lock request made it
   * give way before the marker, or the marker hit its lock timeout. `waiting`
   * that leaves only the attempt marker: it gave way after the zap keep set,
   * before a batch, or before an exclusive-lock attempt, or the exclusive lock
   * was not granted. Every status but `compacted` changes no row of
   * `db_change`.
   */
  status: 'compacted' | 'already' | 'attempted' | 'unavailable' | 'waiting';
  classes: DbChangeCompactionClass[];
  /** Milliseconds the exclusive lock on `db_change` was held (0 when not taken). */
  lockMs: number;
}

/** Collaborators of {@link compactDbChangeHistory} that tests replace. */
export interface DbChangeCompactionOptions {
  /** Ids per copy batch. */
  batchIds?: number;
  /** Longest wait for older transactions. */
  settleWaitMs?: number;
  /** Clock. */
  now?: () => number;
  /** Pause between polls. */
  sleep?: (ms: number) => Promise<void>;
}

interface ClassRow {
  table_name: string;
  op: string;
  n: string | number;
}

interface BatchRow extends ClassRow {
  removed: string | number;
  inserted: string | number;
}

/** Internal signal that rolls the cleanup back without an error log. */
class CompactionDeferred extends Error {
  constructor(readonly status: 'waiting' | 'already' | 'attempted') {
    super(status);
    this.name = 'CompactionDeferred';
  }
}

/**
 * A `nostr_zap_receipt` UPDATE row `d` of the flip loop: in the window, only
 * `payer_account_id` changed, and it was set or cleared (exactly one side is
 * null). A change from one account to another (the account merge) is not one.
 */
const ZAP_FLIP_SQL = `d.op = 'UPDATE' AND d.table_name = 'nostr_zap_receipt'
        AND d.at >= '${ZAP_FLIP_FROM}'::timestamptz AND d.at < '${ZAP_FLIP_UNTIL}'::timestamptz
        AND jsonb_typeof(d.before) = 'object' AND jsonb_typeof(d.after) = 'object'
        AND db_change_changed_columns(d.before, d.after) = ARRAY['payer_account_id']::text[]
        AND (jsonb_typeof(d.before -> 'payer_account_id') = 'null')
          <> (jsonb_typeof(d.after -> 'payer_account_id') = 'null')`;

/** The removal rules of the cleanup as one SQL expression over row `d`. */
function removableSql(logTables: readonly string[]): string {
  const inserts = logTables
    .map(
      (table) => `WHEN d.op = 'INSERT' AND d.table_name = '${table}' THEN CASE
        WHEN d.after ->> 'id' ~ '${UUID_TEXT}'
          THEN EXISTS (SELECT 1 FROM ${quoteIdent(table)} AS s WHERE s.id = (d.after ->> 'id')::uuid)
        ELSE false
      END`,
    )
    .join('\n      ');
  return `CASE
      ${inserts}
      WHEN ${ZAP_FLIP_SQL}
        THEN NOT EXISTS (SELECT 1 FROM db_change_zap_keep AS z WHERE z.id = d.id)
      WHEN d.op = 'UPDATE' THEN db_change_operational_only(d.table_name, d.before, d.after)
      ELSE false
    END`;
}

/** Double-quoted SQL identifier. */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Map key of one `(table_name, op)` class. */
function classKey(tableName: string, op: string): string {
  return JSON.stringify([tableName, op]);
}

/** Count of a class, 0 when absent. */
function countOf(counts: ReadonlyMap<string, number>, key: string): number {
  return counts.get(key) ?? 0;
}

/** Add `rows` (`n` per class) into `into`. */
function addCounts(into: Map<string, number>, rows: readonly ClassRow[]): void {
  for (const row of rows) {
    const key = classKey(row.table_name, row.op);
    into.set(key, countOf(into, key) + Number(row.n));
  }
}

/** The one row of a query that always returns exactly one row. */
function single<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error('db_change compaction expected one row');
  }
  return row;
}

/**
 * One-time cleanup of the stored `db_change` history (owner decision
 * 2026-12-06): removes INSERT rows of `api_log`, `diagnostic_event`, and
 * `wallet_balance_snapshot` whose source row still exists, UPDATE rows that
 * changed only operational columns ({@link DB_CHANGE_SCHEMA_SQL},
 * `db_change_operational_only`), and the `nostr_zap_receipt` UPDATE rows that
 * changed only `payer_account_id` from 2026-09-14 to 2026-11-10 by setting or
 * clearing it (not a move from one account to another), for a receipt whose
 * such rows all involve one and the same account, except the first and the
 * last such row of that receipt. Every other row keeps its bytes, `id`,
 * `at`, and `txid`.
 *
 * It copies the kept rows into a new table in id batches inside one
 * transaction that holds only ACCESS SHARE locks (which writers pass), so the
 * application's triggers keep writing. After reserving the marker's connection
 * (below), it first takes the advisory key that
 * every boot holds in shared mode during its DDL ({@link holdDbChangeBootLock})
 * exclusively, waiting for running boots of this release, so their DDL never
 * queues behind the copy's locks. A relation lock request that it blocks (DDL
 * or REINDEX of a process that does not take that key, such as an older
 * release, on `db_change`, a log table, or their indexes) makes it give way as
 * `waiting`: it checks before the marker, after the zap keep set, before every
 * batch, and before every exclusive-lock attempt. The steps between two checks
 * are short (the indexes of the copy exist before it, and each batch is counted
 * right after its copy), except the one statement that builds the zap keep set
 * over the window's receipt rows. Right before the copy it commits
 * {@link DB_CHANGE_COMPACTION_ATTEMPT_MARKER} with a 2 s `lock_timeout`
 * (`waiting` when it times out) on a connection it reserved before any table
 * lock, so a run that does not finish is never repeated by a boot alone.
 * Then it takes the exclusive lock, copies the rows written meanwhile, checks
 * per class that kept + removed = before, swaps the tables (primary key, both
 * indexes and the check under their names, owner first, sequence ownership
 * and default, both immutability triggers, privileges), marks the new table with
 * {@link DB_CHANGE_COMPACTED_MARKER}, and drops the old table. A failed check
 * or any error rolls back everything but a committed attempt marker. With
 * either marker set, it reads one catalog value and returns.
 *
 * @param sql - SQL client with `transaction`.
 * @param options - Batch size, wait, clock, and sleep for tests.
 * @returns The outcome with the counts per class.
 * @throws Propagates SQL failures and a count mismatch (everything but a
 *   committed attempt marker rolled back).
 */
export async function compactDbChangeHistory(
  sql: SqlClient,
  options: DbChangeCompactionOptions = {},
): Promise<DbChangeCompactionResult> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const batchIds = options.batchIds ?? COMPACTION_BATCH_IDS;
  const settleWaitMs = options.settleWaitMs ?? COMPACTION_SETTLE_WAIT_MS;
  const none = (status: DbChangeCompactionResult['status']): DbChangeCompactionResult => ({
    status,
    classes: [],
    lockMs: 0,
  });
  /** `already` or `attempted` from the table comment, `null` when the cleanup may run. */
  const markedAs = async (client: SqlClient): Promise<'already' | 'attempted' | null> => {
    const { marker } = single(
      await client.query<{ marker: string | null }>(
        `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS marker`,
      ),
    );
    if (marker === DB_CHANGE_COMPACTED_MARKER) return 'already';
    return marker === DB_CHANGE_COMPACTION_ATTEMPT_MARKER ? 'attempted' : null;
  };
  const marker = await markedAs(sql);
  if (marker !== null) {
    return none(marker);
  }
  if (sql.transaction === undefined) {
    return none('unavailable');
  }
  const transaction = sql.transaction.bind(sql);
  // The attempt marker's own connection is taken before any table lock. Taken
  // later, it could wait for a free pool connection behind writers that wait
  // for a request this transaction blocks, a wait no lock timeout ends.
  let decideMarker!: (write: boolean) => void;
  const markerDecided = new Promise<boolean>((resolve) => {
    decideMarker = resolve;
  });
  let markerReserved!: () => void;
  const reserved = new Promise<void>((resolve) => {
    markerReserved = resolve;
  });
  const marking = transaction(async (mark) => {
    await mark.execute("SET LOCAL lock_timeout = '2s'");
    markerReserved();
    if (await markerDecided) {
      await mark.execute(`COMMENT ON TABLE db_change IS '${DB_CHANGE_COMPACTION_ATTEMPT_MARKER}'`);
    }
  });
  // Every rejection of `marking` is handled where it is awaited.
  marking.catch(() => undefined);
  await Promise.race([reserved, marking]);
  return transaction(async (tx) => {
    // Exclusive for the whole transaction: waits until no boot holds the key
    // in shared mode (its DDL is done) and no other cleanup runs, and keeps
    // every later boot from starting its DDL until this transaction ends.
    await tx.query('SELECT pg_advisory_xact_lock($1)', [COMPACTION_LOCK_KEY]);
    // Locking by name resolves db_change afresh: a cleanup that ran while this
    // one waited has swapped the table, and the marker is on the new one.
    await tx.execute('LOCK TABLE db_change IN ACCESS SHARE MODE');
    const inside = await markedAs(tx);
    if (inside !== null) {
      throw new CompactionDeferred(inside);
    }
    // A writer takes its row-exclusive lock on db_change before nextval
    // hands it an id. So every transaction that may still hold an id at or
    // below the cut held that lock when the cut was read: once those
    // transactions have ended, every row at or below the cut is committed
    // or gone. The wait reads pg_locks only and blocks no writer.
    const cut = Number(
      single(
        await tx.query<{ cut: string | number }>(
          `SELECT COALESCE(pg_sequence_last_value(pg_get_serial_sequence('public.db_change', 'id')::regclass), 0) AS cut`,
        ),
      ).cut,
    );
    const { writers } = single(
      await tx.query<{ writers: string }>(
        `SELECT COALESCE(array_agg(virtualtransaction), ARRAY[]::text[])::text AS writers
           FROM pg_locks
           WHERE relation = 'public.db_change'::regclass AND mode = 'RowExclusiveLock' AND granted`,
      ),
    );
    const waitUntil = now() + settleWaitMs;
    for (;;) {
      const settled = single(
        await tx.query<{ done: boolean }>(
          `SELECT NOT EXISTS (
               SELECT 1 FROM pg_locks
               WHERE relation = 'public.db_change'::regclass AND mode = 'RowExclusiveLock' AND granted
                 AND virtualtransaction = ANY ($1::text[])
             ) AS done`,
          [writers],
        ),
      );
      if (settled.done) break;
      if (now() >= waitUntil) {
        throw new CompactionDeferred('waiting');
      }
      await sleep(500);
    }
    const logTables: string[] = [];
    for (const table of STORED_ONCE_TABLES) {
      const found = single(
        await tx.query<{ ok: boolean }>('SELECT to_regclass($1) IS NOT NULL AS ok', [
          `public.${table}`,
        ]),
      );
      if (found.ok) logTables.push(table);
    }
    // A relation lock request that this transaction blocks (DDL or REINDEX
    // of a process that does not take the boot key, such as an older
    // release, or an operator's statement, on db_change, a log table, or one
    // of their indexes) would hold every write behind it until this
    // transaction ends. The cleanup gives way to it before the marker, after
    // the zap keep set, before every batch, and before every exclusive-lock
    // attempt.
    const giveWayToWaiters = async (): Promise<void> => {
      const { waiting } = single(
        await tx.query<{ waiting: boolean }>(
          `SELECT EXISTS (
               SELECT 1 FROM pg_locks AS w
               WHERE w.locktype = 'relation' AND NOT w.granted
                 AND pg_backend_pid() = ANY (pg_blocking_pids(w.pid))
             ) AS waiting`,
        ),
      );
      if (waiting) {
        throw new CompactionDeferred('waiting');
      }
    };
    await giveWayToWaiters();
    // Committed on the connection reserved above, before the copy writes
    // anything: a run that does not finish is never started again by a boot
    // alone. The lock timeout keeps it from waiting behind a long lock
    // holder (or a request queued behind this transaction) without limit.
    decideMarker(true);
    await marking.catch((error: unknown) => {
      throw sqlState(error) === '55P03' ? new CompactionDeferred('waiting') : error;
    });
    await tx.execute('CREATE TEMP TABLE db_change_zap_keep (id bigint PRIMARY KEY) ON COMMIT DROP');
    // Per receipt: the first and the last set-or-clear row stay, and every
    // such row stays when they involve more than one account.
    await tx.execute(
      `INSERT INTO db_change_zap_keep (id)
         SELECT DISTINCT unnest(
           CASE
             WHEN count(DISTINCT COALESCE(d.after ->> 'payer_account_id', d.before ->> 'payer_account_id')) = 1
               THEN ARRAY[min(d.id), max(d.id)]
             ELSE array_agg(d.id)
           END
         )
         FROM db_change AS d
         WHERE ${ZAP_FLIP_SQL}
         GROUP BY d.after ->> 'event_id'`,
    );
    await giveWayToWaiters();
    // The primary key and both indexes exist before the copy, so no long
    // statement runs after the last batch.
    await tx.execute(`CREATE TABLE db_change_compact (
  id bigint NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  txid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  table_name text NOT NULL,
  op text NOT NULL,
  before jsonb,
  after jsonb,
  CONSTRAINT db_change_compact_op_check CHECK (op IN ('INSERT', 'UPDATE', 'DELETE'))
)`);
    await tx.execute(
      'ALTER TABLE db_change_compact ADD CONSTRAINT db_change_compact_pkey PRIMARY KEY (id)',
    );
    await tx.execute('CREATE INDEX db_change_compact_at_idx ON db_change_compact (at)');
    await tx.execute(
      'CREATE INDEX db_change_compact_table_at_idx ON db_change_compact (table_name, at)',
    );
    const copySql = `WITH src AS MATERIALIZED (
  SELECT d.id, d.at, d.txid, d.table_name, d.op, d.before, d.after,
    (${removableSql(logTables)}) AS removable
  FROM db_change AS d
  WHERE d.id > $1 AND d.id <= $2
), kept AS (
  INSERT INTO db_change_compact (id, at, txid, table_name, op, before, after)
  SELECT id, at, txid, table_name, op, before, after FROM src WHERE NOT removable
  RETURNING 1
)
SELECT table_name, op, count(*) AS n, count(*) FILTER (WHERE removable) AS removed,
  (SELECT count(*) FROM kept) AS inserted
FROM src GROUP BY table_name, op`;
    const scanned = new Map<string, number>();
    const removed = new Map<string, number>();
    const copy = async (from: number, to: string | number): Promise<void> => {
      const rows = await tx.query<BatchRow>(copySql, [from, to]);
      addCounts(scanned, rows);
      addCounts(
        removed,
        rows.map((row) => ({ table_name: row.table_name, op: row.op, n: row.removed })),
      );
      const copied = rows.reduce((sum, row) => sum + Number(row.n) - Number(row.removed), 0);
      if (rows.length > 0 && copied !== Number(single(rows).inserted)) {
        throw new Error('db_change compaction copied a different number of rows');
      }
    };
    // Independent counts of each id range in both tables, right after its
    // copy: the old table is append-only and nothing else writes the copy.
    const before = new Map<string, number>();
    const kept = new Map<string, number>();
    const countBoth = async (lo: number | string, hi: number | string): Promise<void> => {
      addCounts(
        before,
        await tx.query<ClassRow>(
          `SELECT table_name, op, count(*) AS n FROM db_change
             WHERE id > $1 AND id <= $2 GROUP BY table_name, op`,
          [lo, hi],
        ),
      );
      addCounts(
        kept,
        await tx.query<ClassRow>(
          `SELECT table_name, op, count(*) AS n FROM db_change_compact
             WHERE id > $1 AND id <= $2 GROUP BY table_name, op`,
          [lo, hi],
        ),
      );
    };
    const first = Number(
      single(
        await tx.query<{ lo: string | number }>(
          'SELECT COALESCE(min(id), 1) - 1 AS lo FROM db_change',
        ),
      ).lo,
    );
    for (let lo = first; lo < cut; lo += batchIds) {
      const hi = Math.min(lo + batchIds, cut);
      await giveWayToWaiters();
      await copy(lo, hi);
      await countBoth(lo, hi);
    }
    let lockedAt = 0;
    for (let attempt = 1; ; attempt += 1) {
      await giveWayToWaiters();
      await tx.execute('SAVEPOINT db_change_lock');
      try {
        await tx.execute("SET LOCAL lock_timeout = '2s'");
        await tx.execute('LOCK TABLE db_change IN ACCESS EXCLUSIVE MODE');
        await tx.execute('RELEASE SAVEPOINT db_change_lock');
        await tx.execute("SET LOCAL lock_timeout = '0'");
        lockedAt = now();
        break;
      } catch (error) {
        await tx.execute('ROLLBACK TO SAVEPOINT db_change_lock');
        // A lock timeout, or a deadlock Postgres resolved against this
        // attempt: try again, up to the limit.
        const retry = ['55P03', '40P01'].includes(sqlState(error) ?? '');
        if (!retry || attempt >= COMPACTION_LOCK_ATTEMPTS) {
          throw retry ? new CompactionDeferred('waiting') : error;
        }
        await sleep(1_000);
      }
    }
    // Rows written while the batches ran: every writer has ended under the lock.
    await copy(cut, MAX_ID);
    await countBoth(cut, MAX_ID);
    const classes: DbChangeCompactionClass[] = [];
    for (const key of [...before.keys()].sort()) {
      const [tableName, op] = JSON.parse(key) as [string, string];
      const total = countOf(before, key);
      const keptN = countOf(kept, key);
      const removedN = countOf(removed, key);
      if (keptN + removedN !== total || countOf(scanned, key) !== total) {
        throw new Error('db_change compaction counts do not add up');
      }
      classes.push({ tableName, op, before: total, kept: keptN, removed: removedN });
    }
    if ([...kept.keys()].some((key) => !before.has(key))) {
      throw new Error('db_change compaction counts do not add up');
    }
    await tx.execute(SWAP_SQL);
    await tx.execute('DROP TABLE db_change_retired');
    return { status: 'compacted', classes, lockMs: now() - lockedAt } as const;
  })
    .catch((error: unknown) => {
      if (error instanceof CompactionDeferred) {
        return none(error.status);
      }
      throw error;
    })
    .finally(async () => {
      // Without a marker decision (an early return or a failure before the
      // marker), the reserved transaction commits without writing anything.
      decideMarker(false);
      await marking.catch(() => undefined);
    });
}

/**
 * Swap of the cleanup, run under the exclusive lock on `db_change`: the old
 * table and its names become `db_change_retired`, the copy takes every name,
 * the sequence (ownership, default; its value is unchanged, so new ids stay
 * above the old maximum), both immutability triggers, owner and privileges of
 * the old table, and the marker comment.
 */
const SWAP_SQL = `DO $swap$
DECLARE
  seq regclass := pg_get_serial_sequence('public.db_change', 'id')::regclass;
  old_owner name;
  r record;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO old_owner FROM pg_class c WHERE c.oid = 'public.db_change'::regclass;
  ALTER TABLE db_change RENAME TO db_change_retired;
  ALTER TABLE db_change_retired RENAME CONSTRAINT db_change_pkey TO db_change_retired_pkey;
  ALTER TABLE db_change_retired RENAME CONSTRAINT db_change_op_check TO db_change_retired_op_check;
  ALTER INDEX db_change_at_idx RENAME TO db_change_retired_at_idx;
  ALTER INDEX db_change_table_at_idx RENAME TO db_change_retired_table_at_idx;
  ALTER TABLE db_change_compact RENAME TO db_change;
  ALTER TABLE db_change RENAME CONSTRAINT db_change_compact_pkey TO db_change_pkey;
  ALTER TABLE db_change RENAME CONSTRAINT db_change_compact_op_check TO db_change_op_check;
  ALTER INDEX db_change_compact_at_idx RENAME TO db_change_at_idx;
  ALTER INDEX db_change_compact_table_at_idx RENAME TO db_change_table_at_idx;
  -- The owner first: a sequence can only be owned by a column of a table
  -- with the same owner, and the copy still belongs to current_user.
  IF old_owner IS DISTINCT FROM current_user THEN
    EXECUTE format('ALTER TABLE db_change OWNER TO %I', old_owner);
  END IF;
  EXECUTE format('ALTER SEQUENCE %s OWNED BY db_change.id', seq);
  EXECUTE format('ALTER TABLE db_change ALTER COLUMN id SET DEFAULT nextval(%L::regclass)', seq::text);
  FOR r IN
    SELECT acl.privilege_type, acl.grantee, acl.is_grantable
    FROM pg_class c, aclexplode(c.relacl) AS acl
    WHERE c.oid = 'public.db_change_retired'::regclass
  LOOP
    EXECUTE format(
      'GRANT %s ON db_change TO %s%s',
      r.privilege_type,
      CASE WHEN r.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r.grantee)) END,
      CASE WHEN r.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    );
  END LOOP;
  CREATE TRIGGER db_change_immutable BEFORE UPDATE OR DELETE ON db_change FOR EACH ROW EXECUTE PROCEDURE db_change_immutable();
  CREATE TRIGGER db_change_no_truncate BEFORE TRUNCATE ON db_change FOR EACH STATEMENT EXECUTE PROCEDURE db_change_immutable();
  EXECUTE format('COMMENT ON TABLE db_change IS %L', '${DB_CHANGE_COMPACTED_MARKER}');
END;
$swap$`;

/** Log the outcome of the cleanup once: counts only, never row contents. */
function logCompaction(result: DbChangeCompactionResult): void {
  if (result.status !== 'compacted') {
    if (result.status !== 'already') {
      logEvent('db_change.compaction.skipped', { status: result.status });
    }
    return;
  }
  for (const entry of result.classes) {
    logEvent('db_change.compaction.class', {
      table: entry.tableName,
      op: entry.op,
      before: entry.before,
      kept: entry.kept,
      removed: entry.removed,
    });
  }
  logEvent('db_change.compacted', {
    before: result.classes.reduce((sum, entry) => sum + entry.before, 0),
    kept: result.classes.reduce((sum, entry) => sum + entry.kept, 0),
    removed: result.classes.reduce((sum, entry) => sum + entry.removed, 0),
    lockMs: result.lockMs,
  });
}

/**
 * Operator dump of `db_change`, newest `at` then `id` first.
 *
 * @param sql - Parameter-bound SQL client.
 * @param limit - Maximum rows.
 * @returns Stored log rows (`txid` as string).
 */
export async function listDbChanges(
  sql: SqlClient,
  limit: number,
): Promise<
  Array<{
    id: number;
    at: string;
    txid: string;
    tableName: string;
    op: string;
    before: unknown;
    after: unknown;
  }>
> {
  const rows = await sql.query<{
    id: number | string;
    at: Date | string;
    txid: string | number;
    table_name: string;
    op: string;
    before: unknown;
    after: unknown;
  }>(
    `SELECT id, at, txid::text AS txid, table_name, op, before, after
     FROM db_change
     ORDER BY at DESC, id DESC
     LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    at: row.at instanceof Date ? row.at.toISOString() : new Date(row.at).toISOString(),
    txid: String(row.txid),
    tableName: row.table_name,
    op: row.op,
    before: row.before,
    after: row.after,
  }));
}
