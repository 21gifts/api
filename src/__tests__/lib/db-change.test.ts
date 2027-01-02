import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi, type MockInstance } from 'vitest';
import type { SqlClient } from '@/lib/auth/sql';
import {
  compactDbChangeHistory,
  DB_CHANGE_COMPACTED_MARKER,
  DB_CHANGE_COMPACTION_ATTEMPT_MARKER,
  DB_CHANGE_SCHEMA_SQL,
  listDbChanges,
  migrateDbChangeSchema,
  holdDbChangeBootLock,
} from '@/lib/db-change';
import { DEBUG_DB_SECRET_COLUMNS } from '@/lib/debug-db';

class MockSql implements SqlClient {
  executes: { text: string; params: readonly unknown[] }[] = [];
  queries: { text: string; params: readonly unknown[] }[] = [];
  failAt: number | undefined;
  nextRows: unknown[] = [];

  async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
    this.queries.push({ text, params });
    return this.nextRows as T[];
  }

  async execute(text: string, params: readonly unknown[] = []): Promise<void> {
    this.executes.push({ text, params });
    if (this.failAt !== undefined && this.executes.length === this.failAt) {
      throw new Error('ddl failed');
    }
  }
}

describe('DB_CHANGE_SCHEMA_SQL', () => {
  it('defines pgcrypto, db_change columns, redact secrets, and attach triggers', () => {
    expect(DB_CHANGE_SCHEMA_SQL[0]).toMatch(/CREATE EXTENSION IF NOT EXISTS pgcrypto/i);
    expect(DB_CHANGE_SCHEMA_SQL[1]).toMatch(/CREATE TABLE IF NOT EXISTS db_change/i);
    expect(DB_CHANGE_SCHEMA_SQL[1]).toMatch(/before jsonb/);
    expect(DB_CHANGE_SCHEMA_SQL[1]).toMatch(/after jsonb/);
    const joined = DB_CHANGE_SCHEMA_SQL.join('\n');
    expect(joined).toMatch(/db_change/);
    expect(joined).toMatch(/log_db_change/);
    expect(joined).toMatch(/pgcrypto/);
    expect(joined).toMatch(/token/);
    expect(joined).toMatch(/challenge/);
    expect(joined).toMatch(/nostr_nsec_ciphertext/);
    expect(joined).toMatch(
      /'nostr_nsec_ciphertext', 'viewer_mnemonic_ciphertext', 'nsec_ciphertext', 'mnemonic_ciphertext', 'nonce'/,
    );
    expect(DEBUG_DB_SECRET_COLUMNS).toContain('viewer_mnemonic_ciphertext');
    // The retired Nostr keys and retired Spark viewers.
    expect(DEBUG_DB_SECRET_COLUMNS).toContain('nsec_ciphertext');
    expect(DEBUG_DB_SECRET_COLUMNS).toContain('mnemonic_ciphertext');
    expect(joined).toMatch(/nonce/);
    expect(joined).toMatch(/view_key/);
    expect(joined).toMatch(/endpoint/);
    expect(joined).toMatch(/p256dh/);
    expect(joined).toMatch(/auth/);
    expect(joined).toMatch(/delivered_endpoints/);
    expect(joined).toMatch(/skip_endpoints/);
    expect(joined).toMatch(
      /'skip_endpoints', 'session_token', 'recovery_share_ciphertext', 'ciphertext', 'v2_quote_key'\]/,
    );
    const guardBlock = joined.slice(joined.indexOf('$guard$'));
    const dropAt = guardBlock.indexOf('DROP TRIGGER IF EXISTS db_change_immutable');
    const afterMatchAt = guardBlock.indexOf("a.view_key = d.after ->> 'view_key'");
    const beforeMatchAt = guardBlock.indexOf("a.view_key = d.before ->> 'view_key'");
    const recreateAt = guardBlock.indexOf(
      'CREATE TRIGGER db_change_immutable BEFORE UPDATE OR DELETE ON db_change',
    );
    expect(dropAt).toBeGreaterThan(-1);
    expect(guardBlock).not.toContain("table_name = 'wallet_token_transaction'");
    expect(guardBlock).not.toContain("before = before - 'payload'");
    expect(afterMatchAt).toBeGreaterThan(dropAt);
    expect(beforeMatchAt).toBeGreaterThan(afterMatchAt);
    expect(recreateAt).toBeGreaterThan(beforeMatchAt);
    expect(joined.split('DROP TRIGGER IF EXISTS db_change_immutable').length - 1).toBe(1);
    expect(joined).toMatch(/trg_db_change/);
    expect(joined).toMatch(/append-only/);
    expect(joined).toMatch(/BEFORE TRUNCATE/);
    expect(joined).toMatch(/outj ->> k/);
    expect(joined).toMatch(/IS NOT DISTINCT FROM/);
    expect(joined).toMatch(/tablename <> 'db_change'/);
    expect(joined).toMatch(/EXECUTE PROCEDURE/);
  });

  it('stores log tables once and skips operational-only UPDATEs, from one reviewed list', () => {
    const storedOnce = DB_CHANGE_SCHEMA_SQL[5] ?? '';
    expect(storedOnce).toContain('CREATE OR REPLACE FUNCTION db_change_insert_stored_once');
    expect(storedOnce).toContain("t IN ('api_log', 'diagnostic_event', 'wallet_balance_snapshot')");
    const operational = DB_CHANGE_SCHEMA_SQL[6] ?? '';
    expect(operational).toContain('CREATE OR REPLACE FUNCTION db_change_operational_columns');
    expect(operational).toContain(
      "WHEN 'shop_payment' THEN ARRAY['next_settle_at', 'next_history_at']",
    );
    expect(operational).toContain("WHEN 'wallet_transfer' THEN ARRAY['last_seen_at']");
    // App-report watermarks are not our poller: wallet_payment changes stay logged.
    expect(operational).not.toContain('wallet_payment');
    expect(operational).toContain("WHEN 'push_outbox' THEN ARRAY['claimed_until']");
    expect(operational).toContain("WHEN 'message' THEN ARRAY['claimed_until']");
    expect(operational).toContain("WHEN 'conversation_message' THEN ARRAY['claimed_until']");
    expect(operational).toContain(
      "WHEN 'shop_identity' THEN ARRAY['ocp_place_claimed_until', 'ocp_place_claim', 'ocp_photos_claimed_until', 'ocp_photos_claim']",
    );
    // Pending flags and generations stay logged.
    expect(operational).not.toContain('_pending');
    expect(operational).not.toContain('_generation');
    expect(DB_CHANGE_SCHEMA_SQL[7]).toContain(
      'CREATE OR REPLACE FUNCTION db_change_changed_columns',
    );
    expect(DB_CHANGE_SCHEMA_SQL[8]).toContain(
      'CREATE OR REPLACE FUNCTION db_change_operational_only',
    );
    const logFn = DB_CHANGE_SCHEMA_SQL[9] ?? '';
    const insertBranch = logFn.slice(
      logFn.indexOf("IF TG_OP = 'INSERT'"),
      logFn.indexOf("ELSIF TG_OP = 'UPDATE'"),
    );
    expect(insertBranch).toContain('IF db_change_insert_stored_once(TG_TABLE_NAME) THEN');
    // The operational check runs after the no-op check, on the raw images, before redaction.
    const noopAt = logFn.indexOf('rawold IS NOT DISTINCT FROM rawnew');
    const operationalAt = logFn.indexOf(
      'db_change_operational_only(TG_TABLE_NAME, rawold, rawnew)',
    );
    expect(operationalAt).toBeGreaterThan(noopAt);
    expect(logFn.indexOf('db_change_redact(rawold)')).toBeGreaterThan(operationalAt);
    // DELETE is always logged.
    const deleteBranch = logFn.slice(logFn.indexOf("ELSIF TG_OP = 'DELETE'"));
    expect(deleteBranch).not.toContain('stored_once');
    expect(deleteBranch).not.toContain('operational');
  });

  it('keeps docs/schema/db_change.sql identical to every statement', () => {
    const doc = readFileSync(join(process.cwd(), 'docs/schema/db_change.sql'), 'utf8');
    for (const statement of DB_CHANGE_SCHEMA_SQL) {
      expect(doc).toContain(statement.replace(/;$/, ''));
    }
  });

  it('replaces unchanged bytea columns on UPDATE with a hashed reference', () => {
    const logFn = DB_CHANGE_SCHEMA_SQL[9] ?? '';
    expect(logFn).toContain('CREATE OR REPLACE FUNCTION log_db_change()');
    expect(logFn).toContain('a.attrelid = TG_RELID');
    expect(logFn).toContain("a.atttypid = 'bytea'::regtype");
    expect(logFn).toContain('NOT a.attisdropped');
    expect(logFn).toContain("'unchanged', true");
    expect(logFn).toContain("encode(digest(convert_to(rawold ->> k, 'UTF8'), 'sha256'), 'hex')");
    expect(logFn).toContain('octet_length(rawold ->> k)');
    expect(logFn).toContain('rawold -> k = rawnew -> k');
    expect(logFn).toContain('beforej -> k = rawold -> k');
    const noopAt = logFn.indexOf('rawold IS NOT DISTINCT FROM rawnew');
    const redactAt = logFn.indexOf('db_change_redact(rawold)');
    expect(noopAt).toBeGreaterThan(-1);
    expect(redactAt).toBeGreaterThan(noopAt);
    const insertBranch = logFn.slice(
      logFn.indexOf("IF TG_OP = 'INSERT'"),
      logFn.indexOf("ELSIF TG_OP = 'UPDATE'"),
    );
    const deleteBranch = logFn.slice(
      logFn.indexOf("ELSIF TG_OP = 'DELETE'"),
      logFn.indexOf('RETURN NULL;'),
    );
    expect(insertBranch).not.toContain('unchanged');
    expect(deleteBranch).not.toContain('unchanged');
    expect(logFn.split('pg_attribute').length - 1).toBe(1);
  });
});

describe('secret column lists', () => {
  it('keep docs/schema/db_change.sql and DEBUG_DB_SECRET_COLUMNS in step with db_change_redact', () => {
    const redact = DB_CHANGE_SCHEMA_SQL[4] ?? '';
    expect(redact).toContain('CREATE OR REPLACE FUNCTION db_change_redact');
    const doc = readFileSync(join(process.cwd(), 'docs/schema/db_change.sql'), 'utf8');
    expect(doc).toContain(redact.replace(/;$/, ''));
    const listed = /ARRAY\[('[^\]]+')\]/.exec(redact)?.[1] ?? '';
    const names = listed.split(', ').map((name) => name.replace(/'/g, ''));
    expect(names).toEqual([...DEBUG_DB_SECRET_COLUMNS]);
    expect(names).toContain('recovery_share_ciphertext');
    expect(names).toContain('ciphertext');
    expect(names).toContain('v2_quote_key');
  });
});

describe('migrateDbChangeSchema', () => {
  it('runs every DB_CHANGE_SCHEMA_SQL statement', async () => {
    const sql = new MockSql();
    await migrateDbChangeSchema(sql);
    expect(sql.executes.map((e) => e.text)).toEqual([...DB_CHANGE_SCHEMA_SQL]);
  });

  it('propagates a failed statement', async () => {
    const sql = new MockSql();
    sql.failAt = 2;
    await expect(migrateDbChangeSchema(sql)).rejects.toThrow(/ddl failed/);
  });

  it('starts the history cleanup in the background and logs its counts once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const sql = new ScriptSql();
      await migrateDbChangeSchema(sql, { compactHistory: true });
      await vi.waitFor(() => expect(events(warn)).toContain('db_change.compacted'));
      const lines = logged(warn);
      expect(lines.filter((line) => line['event'] === 'db_change.compaction.class')).toEqual([
        expect.objectContaining({ table: 'api_log', op: 'INSERT', before: 3, kept: 1, removed: 2 }),
        expect.objectContaining({
          table: 'shop_payment',
          op: 'UPDATE',
          before: 2,
          kept: 0,
          removed: 2,
        }),
      ]);
      expect(lines.find((line) => line['event'] === 'db_change.compacted')).toMatchObject({
        before: 5,
        kept: 1,
        removed: 4,
      });
      // Counts only: no row content reaches the log.
      expect(JSON.stringify(lines)).not.toContain('after');
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a skipped cleanup, nothing when it already ran, and a failure by name and SQLSTATE only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const attempted = new ScriptSql();
      attempted.marker = DB_CHANGE_COMPACTION_ATTEMPT_MARKER;
      await migrateDbChangeSchema(attempted, { compactHistory: true });
      await vi.waitFor(() => expect(events(warn)).toContain('db_change.compaction.skipped'));
      expect(
        logged(warn).find((line) => line['event'] === 'db_change.compaction.skipped'),
      ).toMatchObject({ status: 'attempted' });

      warn.mockClear();
      const done = new ScriptSql();
      done.marker = DB_CHANGE_COMPACTED_MARKER;
      await migrateDbChangeSchema(done, { compactHistory: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(events(warn)).toEqual([]);

      const failing = new ScriptSql();
      failing.failOn = /ACCESS EXCLUSIVE/;
      failing.failWith = Object.assign(new Error('value 42 in row'), { errno: '42P01' });
      await migrateDbChangeSchema(failing, { compactHistory: true });
      await vi.waitFor(() => expect(events(warn)).toContain('db_change.compaction.failed'));
      const failure = logged(warn).find((line) => line['event'] === 'db_change.compaction.failed');
      expect(failure).toEqual(expect.objectContaining({ reason: 'Error', sqlState: '42P01' }));
      expect(JSON.stringify(failure)).not.toContain('value 42');

      warn.mockClear();
      const odd = new ScriptSql();
      odd.failOn = /ACCESS EXCLUSIVE/;
      odd.failWith = 'not an error';
      await migrateDbChangeSchema(odd, { compactHistory: true });
      await vi.waitFor(() => expect(events(warn)).toContain('db_change.compaction.failed'));
      expect(logged(warn).find((line) => line['event'] === 'db_change.compaction.failed')).toEqual(
        expect.objectContaining({ reason: 'unknown' }),
      );
      expect(
        logged(warn).find((line) => line['event'] === 'db_change.compaction.failed'),
      ).not.toHaveProperty('sqlState');
    } finally {
      warn.mockRestore();
    }
  });
});

/** Console lines of `logEvent`. */
function logged(warn: MockInstance): Record<string, unknown>[] {
  return warn.mock.calls
    .map((call) => String(call[0]))
    .filter((text) => text.startsWith('{'))
    .map((text) => JSON.parse(text) as Record<string, unknown>);
}

function events(warn: MockInstance): unknown[] {
  return logged(warn).map((line) => line['event']);
}

/**
 * A scripted database for {@link compactDbChangeHistory}: it answers each
 * statement by its text, the way Postgres answers on the seeded rows of the
 * Postgres integration test.
 */
class ScriptSql implements SqlClient {
  statements: string[] = [];
  params: unknown[][] = [];
  marker: string | null = null;
  insideMarker: string | null = null;
  lockOk = true;
  cut = 6;
  settleAfter = 0;
  polls = 0;
  lockTimeouts = 0;
  /** SQLSTATE of the refused exclusive-lock attempts: lock timeout or deadlock. */
  lockErrno = '55P03';
  logTables = new Set(['api_log', 'diagnostic_event']);
  failOn: RegExp | null = null;
  failWith: unknown = null;
  /** Per batch range `lo`: the class counts the copy statement returns. */
  batches = new Map<number, Record<string, unknown>[]>([
    [
      0,
      [
        { table_name: 'api_log', op: 'INSERT', n: '3', removed: '2', inserted: '1' },
        { table_name: 'shop_payment', op: 'UPDATE', n: 2, removed: 2, inserted: 1 },
      ],
    ],
  ]);
  beforeCounts: Record<string, unknown>[] = [
    { table_name: 'api_log', op: 'INSERT', n: '3' },
    { table_name: 'shop_payment', op: 'UPDATE', n: '2' },
  ];
  keptCounts: Record<string, unknown>[] = [{ table_name: 'api_log', op: 'INSERT', n: '1' }];
  minId: number | string = 0;
  transactions = 0;
  emptyMarker = false;
  /** The waiter check (1-based) that finds a waiting lock request; 0: none. */
  waitingAt = 0;
  waiterChecks = 0;

  async transaction<T>(run: (tx: SqlClient) => Promise<T>): Promise<T> {
    this.transactions += 1;
    return run(this);
  }

  async execute(text: string, params: readonly unknown[] = []): Promise<void> {
    await this.query(text, params);
  }

  async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
    this.statements.push(text);
    this.params.push([...params]);
    if (this.failOn?.test(text) === true) {
      if (text.includes('ACCESS EXCLUSIVE') && this.lockTimeouts > 0) {
        this.lockTimeouts -= 1;
      }
      throw this.failWith;
    }
    if (text.includes('ACCESS EXCLUSIVE') && this.lockTimeouts > 0) {
      this.lockTimeouts -= 1;
      throw Object.assign(new Error('lock not granted'), { errno: this.lockErrno });
    }
    if (text.includes('obj_description')) {
      if (this.emptyMarker) return [];
      const marker =
        this.transactions > 0 && this.insideMarker !== null ? this.insideMarker : this.marker;
      return [{ marker }] as T[];
    }
    if (text.includes('pg_try_advisory_xact_lock')) return [{ ok: this.lockOk }] as T[];
    if (text.includes('pg_sequence_last_value')) return [{ cut: String(this.cut) }] as T[];
    if (text.includes('array_agg(virtualtransaction)')) return [{ writers: '{"3/7"}' }] as T[];
    if (text.includes('AS done')) {
      this.polls += 1;
      return [{ done: this.polls > this.settleAfter }] as T[];
    }
    if (text.includes('AS waiting')) {
      this.waiterChecks += 1;
      return [{ waiting: this.waiterChecks === this.waitingAt }] as T[];
    }
    if (text.includes('to_regclass')) {
      return [{ ok: this.logTables.has(String(params[0]).replace('public.', '')) }] as T[];
    }
    if (text.includes('COALESCE(min(id), 1) - 1')) return [{ lo: this.minId }] as T[];
    if (text.startsWith('WITH src AS MATERIALIZED')) {
      return (this.batches.get(Number(params[0])) ?? []) as T[];
    }
    // The seeded rows lie in the first id range; later ranges hold none.
    const firstRange = Number(params[0]) === Number(this.minId);
    if (text.includes('count(*) AS n FROM db_change_compact')) {
      return (firstRange ? this.keptCounts : []) as T[];
    }
    if (text.includes('count(*) AS n FROM db_change')) {
      return (firstRange ? this.beforeCounts : []) as T[];
    }
    return [];
  }
}

describe('holdDbChangeBootLock', () => {
  it('holds the key in shared mode until released, and waits while a cleanup holds it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const free = new ScriptSql();
      let committed = false;
      const run = free.transaction.bind(free);
      free.transaction = async <T>(body: (tx: SqlClient) => Promise<T>): Promise<T> => {
        const result = await run(body);
        committed = true;
        return result;
      };
      const release = await holdDbChangeBootLock(free);
      expect(free.statements).toEqual(['SELECT pg_try_advisory_xact_lock_shared($1) AS ok']);
      expect(committed).toBe(false);
      await release();
      expect(committed).toBe(true);
      expect(events(warn)).toEqual([]);

      const running = new ScriptSql();
      running.lockOk = false;
      await (
        await holdDbChangeBootLock(running)
      )();
      expect(running.statements).toEqual([
        'SELECT pg_try_advisory_xact_lock_shared($1) AS ok',
        'SELECT pg_advisory_xact_lock_shared($1)',
      ]);
      expect(running.params[1]).toEqual(running.params[0]);
      expect(events(warn)).toEqual(['db_change.compaction.boot_waits']);

      const script = new ScriptSql();
      await (
        await holdDbChangeBootLock({
          query: (text, params) => script.query(text, params),
          execute: (text, params) => script.execute(text, params),
        })
      )();
      expect(script.statements).toEqual([]);

      const broken = new ScriptSql();
      broken.failOn = /advisory/;
      broken.failWith = new Error('no lock');
      await expect(holdDbChangeBootLock(broken)).rejects.toThrow('no lock');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('compactDbChangeHistory', () => {
  it('copies in id batches, swaps under the lock, and returns the counts per class', async () => {
    const sql = new ScriptSql();
    sql.batches.set(3, []);
    let clock = 1_000;
    const result = await compactDbChangeHistory(sql, {
      batchIds: 3,
      now: () => (clock += 10),
    });
    expect(result).toEqual({
      status: 'compacted',
      classes: [
        { tableName: 'api_log', op: 'INSERT', before: 3, kept: 1, removed: 2 },
        { tableName: 'shop_payment', op: 'UPDATE', before: 2, kept: 0, removed: 2 },
      ],
      lockMs: 10,
    });
    const copies = sql.params.filter((_, i) => sql.statements[i]?.startsWith('WITH src'));
    expect(copies).toEqual([
      [0, 3],
      [3, 6],
      [6, '9223372036854775807'],
    ]);
    // Only the log tables that exist get an EXISTS check.
    const copySql = sql.statements.find((text) => text.startsWith('WITH src')) ?? '';
    expect(copySql).toContain('FROM "api_log" AS s');
    expect(copySql).toContain('FROM "diagnostic_event" AS s');
    expect(copySql).not.toContain('wallet_balance_snapshot');
    expect(copySql).toContain("'2026-09-14T00:00:00Z'::timestamptz");
    expect(copySql).toContain("'2026-11-11T00:00:00Z'::timestamptz");
    // Order: wait, indexes, copy with its counts per range, lock, catch-up, swap, drop.
    const at = (needle: string): number =>
      sql.statements.findIndex((text) => text.includes(needle));
    expect(at('AS done')).toBeLessThan(at('CREATE TABLE db_change_compact'));
    expect(at('CREATE INDEX db_change_compact_table_at_idx')).toBeLessThan(at('WITH src'));
    // Each range is counted right after its copy, none after the last batch.
    const kinds = sql.statements
      .map((text) =>
        text.startsWith('WITH src')
          ? 'copy'
          : text.includes('FROM db_change_compact\n')
            ? 'kept'
            : text.includes('AS waiting')
              ? 'check'
              : text.includes('ACCESS EXCLUSIVE')
                ? 'lock'
                : null,
      )
      .filter((kind) => kind !== null);
    expect(kinds).toEqual([
      'check',
      'check',
      'check',
      'copy',
      'kept',
      'check',
      'copy',
      'kept',
      'check',
      'lock',
      'copy',
      'kept',
    ]);
    // Any relation lock request this backend blocks: tables, indexes, sequence.
    expect(sql.statements[at('AS waiting')]).toContain(
      'pg_backend_pid() = ANY (pg_blocking_pids(w.pid))',
    );
    expect(at('ACCESS EXCLUSIVE')).toBeLessThan(at('DO $swap$'));
    // The table is locked by name in ACCESS SHARE mode right after the advisory key.
    expect(sql.statements[3]).toBe('LOCK TABLE db_change IN ACCESS SHARE MODE');
    expect(at('DO $swap$')).toBeLessThan(at('DROP TABLE db_change_retired'));
    const swap = sql.statements[at('DO $swap$')] ?? '';
    expect(swap).toContain('RENAME CONSTRAINT db_change_compact_pkey TO db_change_pkey');
    expect(swap).toContain('ALTER INDEX db_change_compact_at_idx RENAME TO db_change_at_idx');
    expect(swap).toContain(
      'ALTER INDEX db_change_compact_table_at_idx RENAME TO db_change_table_at_idx',
    );
    expect(swap).toContain('OWNED BY db_change.id');
    expect(swap).toContain(
      'CREATE TRIGGER db_change_immutable BEFORE UPDATE OR DELETE ON db_change',
    );
    expect(swap).toContain('CREATE TRIGGER db_change_no_truncate BEFORE TRUNCATE ON db_change');
    expect(swap).toContain(DB_CHANGE_COMPACTED_MARKER);
  });

  it('returns at once when the marker is set, without a transaction', async () => {
    const sql = new ScriptSql();
    sql.marker = DB_CHANGE_COMPACTED_MARKER;
    expect(await compactDbChangeHistory(sql)).toEqual({
      status: 'already',
      classes: [],
      lockMs: 0,
    });
    expect(sql.statements).toHaveLength(1);
    expect(sql.transactions).toBe(0);
    const attempted = new ScriptSql();
    attempted.marker = DB_CHANGE_COMPACTION_ATTEMPT_MARKER;
    expect((await compactDbChangeHistory(attempted)).status).toBe('attempted');
    expect(attempted.statements).toHaveLength(1);
    const racedAttempt = new ScriptSql();
    racedAttempt.insideMarker = DB_CHANGE_COMPACTION_ATTEMPT_MARKER;
    expect((await compactDbChangeHistory(racedAttempt)).status).toBe('attempted');
  });

  it('commits the attempt marker after the writer wait and before the copy', async () => {
    const sql = new ScriptSql();
    await compactDbChangeHistory(sql);
    const at = (needle: string): number =>
      sql.statements.findIndex((text) => text.includes(needle));
    expect(sql.statements[at('COMMENT ON TABLE')]).toBe(
      `COMMENT ON TABLE db_change IS '${DB_CHANGE_COMPACTION_ATTEMPT_MARKER}'`,
    );
    expect(at('AS done')).toBeLessThan(at('COMMENT ON TABLE'));
    expect(at('COMMENT ON TABLE')).toBeLessThan(at('CREATE TEMP TABLE'));
    // Its own transaction, bounded by a lock timeout, reserved before any
    // table lock and written after the waiter check.
    expect(sql.statements[1]).toBe("SET LOCAL lock_timeout = '2s'");
    expect(at("SET LOCAL lock_timeout = '2s'")).toBeLessThan(at('pg_advisory_xact_lock'));
    expect(at('AS waiting')).toBeLessThan(at('COMMENT ON TABLE'));
    // The zap keep set and the removal rule share the set-or-clear test.
    const keep = sql.statements[at('INSERT INTO db_change_zap_keep')] ?? '';
    expect(keep).toContain("(jsonb_typeof(d.before -> 'payer_account_id') = 'null')");
    expect(keep).toContain("<> (jsonb_typeof(d.after -> 'payer_account_id') = 'null')");
    expect(sql.statements[at('WITH src')]).toContain(
      "<> (jsonb_typeof(d.after -> 'payer_account_id') = 'null')",
    );
  });

  it('gives way to a lock request waiting on a table it reads, before the marker and before every batch', async () => {
    const early = new ScriptSql();
    early.waitingAt = 1;
    expect(await compactDbChangeHistory(early)).toEqual({
      status: 'waiting',
      classes: [],
      lockMs: 0,
    });
    // Before the marker: a later boot runs the cleanup again.
    expect(early.statements.some((text) => text.startsWith('COMMENT ON TABLE'))).toBe(false);
    expect(early.statements.some((text) => text.startsWith('CREATE TABLE'))).toBe(false);

    const later = new ScriptSql();
    later.waitingAt = 4;
    expect((await compactDbChangeHistory(later, { batchIds: 3 })).status).toBe('waiting');
    // Checked before each batch: the first batch ran, the second did not.
    expect(later.statements.filter((text) => text.startsWith('WITH src'))).toHaveLength(1);
    expect(later.statements.some((text) => text.startsWith('DO $swap$'))).toBe(false);

    // Checked before every exclusive-lock attempt, the retries included.
    const locking = new ScriptSql();
    locking.waitingAt = 6;
    locking.lockTimeouts = 5;
    expect(
      (await compactDbChangeHistory(locking, { batchIds: 3, sleep: async () => undefined })).status,
    ).toBe('waiting');
    expect(locking.statements.filter((text) => text.includes('ACCESS EXCLUSIVE'))).toHaveLength(1);
    expect(locking.statements.some((text) => text.startsWith('DO $swap$'))).toBe(false);
  });

  it('gives way when the attempt marker waits past its lock timeout, and rethrows other errors', async () => {
    const blocked = new ScriptSql();
    blocked.failOn = /^COMMENT ON TABLE/;
    blocked.failWith = Object.assign(new Error('lock timeout'), { errno: '55P03' });
    expect((await compactDbChangeHistory(blocked)).status).toBe('waiting');
    expect(blocked.statements.some((text) => text.startsWith('CREATE TEMP TABLE'))).toBe(false);

    const broken = new ScriptSql();
    broken.failOn = /^COMMENT ON TABLE/;
    broken.failWith = new Error('no comment');
    await expect(compactDbChangeHistory(broken)).rejects.toThrow('no comment');

    // The marker's connection cannot be reserved: nothing else runs.
    const unreserved = new ScriptSql();
    unreserved.failOn = /^SET LOCAL lock_timeout/;
    unreserved.failWith = new Error('no connection');
    await expect(compactDbChangeHistory(unreserved)).rejects.toThrow('no connection');
    expect(unreserved.statements.some((text) => text.includes('pg_advisory_xact_lock'))).toBe(
      false,
    );
  });

  it('is unavailable without transactions, takes the boot key exclusively first, and stops when done meanwhile', async () => {
    const script = new ScriptSql();
    const plain: SqlClient = {
      query: (text, params) => script.query(text, params),
      execute: (text, params) => script.execute(text, params),
    };
    expect((await compactDbChangeHistory(plain)).status).toBe('unavailable');
    const ordered = new ScriptSql();
    await compactDbChangeHistory(ordered);
    // The first statement of the transaction waits for the exclusive key
    // (after the marker's reserved connection set its lock timeout).
    expect(ordered.statements[2]).toBe('SELECT pg_advisory_xact_lock($1)');
    const raced = new ScriptSql();
    raced.insideMarker = DB_CHANGE_COMPACTED_MARKER;
    expect((await compactDbChangeHistory(raced)).status).toBe('already');
    expect(raced.statements.some((text) => text.startsWith('CREATE TABLE'))).toBe(false);
  });

  it('waits for the writers of the cut, and gives up when they do not end in time', async () => {
    const sql = new ScriptSql();
    sql.settleAfter = 2;
    const sleeps: number[] = [];
    let clock = 0;
    const result = await compactDbChangeHistory(sql, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(result.status).toBe('compacted');
    expect(sleeps).toEqual([500, 500]);
    expect(sql.params[sql.statements.findIndex((text) => text.includes('AS done'))]).toEqual([
      '{"3/7"}',
    ]);

    const slow = new ScriptSql();
    slow.settleAfter = 100;
    clock = 0;
    const gaveUp = await compactDbChangeHistory(slow, {
      settleWaitMs: 1_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(gaveUp).toEqual({ status: 'waiting', classes: [], lockMs: 0 });
    expect(slow.statements.some((text) => text.startsWith('CREATE TABLE'))).toBe(false);
  });

  it('uses a real timer by default', async () => {
    vi.useFakeTimers();
    try {
      const sql = new ScriptSql();
      sql.settleAfter = 1;
      const run = compactDbChangeHistory(sql);
      await vi.advanceTimersByTimeAsync(500);
      expect((await run).status).toBe('compacted');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries the exclusive lock after a lock timeout, and gives up after 30 attempts', async () => {
    const sql = new ScriptSql();
    sql.lockTimeouts = 2;
    const sleeps: number[] = [];
    expect(
      (await compactDbChangeHistory(sql, { sleep: async (ms) => void sleeps.push(ms) })).status,
    ).toBe('compacted');
    expect(sleeps).toEqual([1_000, 1_000]);
    expect(
      sql.statements.filter((text) => text === 'ROLLBACK TO SAVEPOINT db_change_lock'),
    ).toHaveLength(2);

    const never = new ScriptSql();
    never.lockTimeouts = 1_000;
    expect(await compactDbChangeHistory(never, { sleep: async () => undefined })).toEqual({
      status: 'waiting',
      classes: [],
      lockMs: 0,
    });
    expect(never.statements.filter((text) => text.includes('ACCESS EXCLUSIVE'))).toHaveLength(30);
    expect(never.statements.some((text) => text.startsWith('DO $swap$'))).toBe(false);

    // A deadlock Postgres resolved against an attempt is retried the same way.
    const deadlocked = new ScriptSql();
    deadlocked.lockTimeouts = 1;
    deadlocked.lockErrno = '40P01';
    expect(
      (await compactDbChangeHistory(deadlocked, { sleep: async () => undefined })).status,
    ).toBe('compacted');
    const stuck = new ScriptSql();
    stuck.lockTimeouts = 1_000;
    stuck.lockErrno = '40P01';
    expect((await compactDbChangeHistory(stuck, { sleep: async () => undefined })).status).toBe(
      'waiting',
    );
  });

  it('rethrows any other error, and every count mismatch, before the swap', async () => {
    const other = new ScriptSql();
    other.failOn = /ACCESS EXCLUSIVE/;
    other.failWith = new Error('boom');
    await expect(compactDbChangeHistory(other, { sleep: async () => undefined })).rejects.toThrow(
      'boom',
    );

    const copied = new ScriptSql();
    copied.batches.set(0, [{ table_name: 'api_log', op: 'INSERT', n: 3, removed: 2, inserted: 2 }]);
    await expect(compactDbChangeHistory(copied)).rejects.toThrow('copied a different number');

    const lost = new ScriptSql();
    lost.keptCounts = [];
    await expect(compactDbChangeHistory(lost)).rejects.toThrow('counts do not add up');

    // The batches saw a row the independent count did not.
    const scanned = new ScriptSql();
    scanned.batches.set(0, [
      { table_name: 'api_log', op: 'INSERT', n: 4, removed: 2, inserted: 2 },
      { table_name: 'shop_payment', op: 'UPDATE', n: 2, removed: 2, inserted: 2 },
    ]);
    await expect(compactDbChangeHistory(scanned)).rejects.toThrow('counts do not add up');

    const extra = new ScriptSql();
    extra.keptCounts = [...extra.keptCounts, { table_name: 'account', op: 'INSERT', n: '1' }];
    await expect(compactDbChangeHistory(extra)).rejects.toThrow('counts do not add up');

    for (const sql of [copied, lost, scanned, extra]) {
      expect(sql.statements.some((text) => text.startsWith('DO $swap$'))).toBe(false);
    }

    const empty = new ScriptSql();
    empty.emptyMarker = true;
    await expect(compactDbChangeHistory(empty)).rejects.toThrow('expected one row');
  });
});

describe('listDbChanges', () => {
  it('maps newest log rows', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: '1',
        at: new Date('2026-09-01T00:00:00.000Z'),
        txid: 9,
        table_name: 'account',
        op: 'INSERT',
        before: null,
        after: { id: 'a' },
      },
      {
        id: 2,
        at: '2026-09-01T01:00:00.000Z',
        txid: '10',
        table_name: 'account',
        op: 'UPDATE',
        before: { id: 'a' },
        after: { id: 'b' },
      },
    ];
    expect(await listDbChanges(sql, 10)).toEqual([
      {
        id: 1,
        at: '2026-09-01T00:00:00.000Z',
        txid: '9',
        tableName: 'account',
        op: 'INSERT',
        before: null,
        after: { id: 'a' },
      },
      {
        id: 2,
        at: '2026-09-01T01:00:00.000Z',
        txid: '10',
        tableName: 'account',
        op: 'UPDATE',
        before: { id: 'a' },
        after: { id: 'b' },
      },
    ]);
    expect(sql.queries[0]?.text).toContain('ORDER BY at DESC, id DESC');
  });
});
