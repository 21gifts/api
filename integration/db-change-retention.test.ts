// agent-resources: cpus=4 memory=8GiB
/**
 * Postgres tests of what `db_change` keeps (owner decision 2026-12-06):
 * log tables stored once (A1), operational-only UPDATEs not logged (A2), and
 * the one-time history cleanup with its table swap (C). Each test runs in its
 * own scratch database, because the cleanup swaps the `db_change` table.
 */
import { SQL } from 'bun';
import { describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import type { SqlClient } from '@/lib/auth/sql';
import {
  compactDbChangeHistory,
  DB_CHANGE_COMPACTED_MARKER,
  DB_CHANGE_COMPACTION_ATTEMPT_MARKER,
  holdDbChangeBootLock,
  migrateDbChangeSchema,
} from '@/lib/db-change';
import { withScratchDatabase } from './db-schema-reference';

const databaseUrl = process.env['DATABASE_URL'];
if (databaseUrl === undefined || databaseUrl === '') {
  throw new Error('DATABASE_URL is required');
}
const adminUrl = databaseUrl;
// Each test creates and drops its own database.
setDefaultTimeout(60_000);

/** The Bun adapter of `src/index.ts` (query, execute, transaction). */
function bunClient(url: string): { client: SqlClient; sql: SQL } {
  const sql = new SQL({ url, max: 10 });
  const client: SqlClient = {
    async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
      return (await sql.unsafe(text, [...params])) as T[];
    },
    async execute(text: string, params: readonly unknown[] = []): Promise<void> {
      await sql.unsafe(text, [...params]);
    },
    async transaction<T>(run: (tx: SqlClient) => Promise<T>): Promise<T> {
      return sql.begin(async (tx) =>
        run({
          query: async <R>(text: string, params: readonly unknown[] = []): Promise<R[]> =>
            (await tx.unsafe(text, [...params])) as R[],
          execute: async (text: string, params: readonly unknown[] = []): Promise<void> => {
            await tx.unsafe(text, [...params]);
          },
        }),
      );
    },
  };
  return { client, sql };
}

/**
 * Minimal tables with the names and columns the rules name. `account` is
 * read by the `view_key` guard of the schema.
 */
const TABLES_SQL = [
  `CREATE TABLE account (id uuid PRIMARY KEY, view_key text, name text)`,
  `CREATE TABLE api_log (id uuid PRIMARY KEY, path text NOT NULL)`,
  `CREATE TABLE diagnostic_event (id uuid PRIMARY KEY, event text NOT NULL)`,
  `CREATE TABLE wallet_balance_snapshot (id uuid PRIMARY KEY, balance_sats bigint NOT NULL)`,
  `CREATE TABLE shop_payment (id uuid PRIMARY KEY, status text NOT NULL,
     next_settle_at timestamptz, next_history_at timestamptz,
     history_offset integer NOT NULL DEFAULT 0, successor_wait_until timestamptz)`,
  `CREATE TABLE wallet_transfer (id text PRIMARY KEY, status text NOT NULL, last_seen_at timestamptz)`,
  `CREATE TABLE wallet_payment (id text PRIMARY KEY, status text NOT NULL, last_observed_at timestamptz)`,
  `CREATE TABLE push_outbox (id uuid PRIMARY KEY, status text NOT NULL, attempts integer NOT NULL DEFAULT 0,
     claimed_until timestamptz, endpoint text)`,
  `CREATE TABLE message (id uuid PRIMARY KEY, text text NOT NULL, claimed_until timestamptz, photo bytea)`,
  `CREATE TABLE conversation_message (id uuid PRIMARY KEY, text text NOT NULL, claimed_until timestamptz)`,
  `CREATE TABLE shop_identity (message_id uuid PRIMARY KEY,
     ocp_place_pending boolean NOT NULL DEFAULT false, ocp_place_generation integer NOT NULL DEFAULT 0,
     ocp_place_claimed_until timestamptz, ocp_place_claim integer NOT NULL DEFAULT 0,
     ocp_photos_pending boolean NOT NULL DEFAULT false, ocp_photos_generation integer NOT NULL DEFAULT 0,
     ocp_photos_claimed_until timestamptz, ocp_photos_claim integer NOT NULL DEFAULT 0)`,
  `CREATE TABLE nostr_zap_receipt (event_id text PRIMARY KEY, payer_account_id uuid, comment text NOT NULL DEFAULT '')`,
  `CREATE TABLE funding_grant (account_id uuid PRIMARY KEY, status text NOT NULL)`,
];

async function withLog<T>(run: (client: SqlClient) => Promise<T>): Promise<T> {
  return withScratchDatabase(adminUrl, async (url) => {
    const { client, sql } = bunClient(url);
    try {
      for (const statement of TABLES_SQL) {
        await client.execute(statement);
      }
      await migrateDbChangeSchema(client);
      return await run(client);
    } finally {
      await sql.close();
    }
  });
}

interface LogRow {
  id: string;
  at: string;
  txid: string;
  table_name: string;
  op: string;
  before: string | null;
  after: string | null;
}

/** Every `db_change` row with its exact stored text, oldest first. */
function logRows(client: SqlClient, table?: string): Promise<LogRow[]> {
  return client.query<LogRow>(
    `SELECT id::text, at::text, txid::text, table_name, op, before::text, after::text
     FROM db_change WHERE $1::text IS NULL OR table_name = $1 ORDER BY db_change.id`,
    [table ?? null],
  );
}

const T = '2026-12-06T10:00:00Z';
const LATER = '2026-12-06T10:00:30Z';

describe('A1: log tables are stored once', () => {
  test('an INSERT into api_log, diagnostic_event, or wallet_balance_snapshot writes no row; UPDATE and DELETE do', async () => {
    await withLog(async (client) => {
      const cases = [
        { table: 'api_log', insert: `INSERT INTO api_log VALUES ($1, '/a')`, set: `path = '/b'` },
        {
          table: 'diagnostic_event',
          insert: `INSERT INTO diagnostic_event VALUES ($1, 'e1')`,
          set: `event = 'e2'`,
        },
        {
          table: 'wallet_balance_snapshot',
          insert: `INSERT INTO wallet_balance_snapshot VALUES ($1, 21)`,
          set: `balance_sats = 22`,
        },
      ];
      for (const entry of cases) {
        const id = crypto.randomUUID();
        await client.execute(entry.insert, [id]);
        expect(await logRows(client, entry.table)).toEqual([]);
        await client.execute(`UPDATE ${entry.table} SET ${entry.set} WHERE id = $1`, [id]);
        await client.execute(`DELETE FROM ${entry.table} WHERE id = $1`, [id]);
        const rows = await logRows(client, entry.table);
        expect(rows.map((row) => row.op)).toEqual(['UPDATE', 'DELETE']);
        // The DELETE keeps the full last image: the only copy once the row is gone.
        expect(JSON.parse(rows[1]?.before ?? 'null')).toMatchObject({ id });
        expect(rows[1]?.after).toBeNull();
      }
      // Any other table keeps its INSERT.
      await client.execute(`INSERT INTO funding_grant VALUES ($1, 'pending')`, [
        crypto.randomUUID(),
      ]);
      expect((await logRows(client, 'funding_grant')).map((row) => row.op)).toEqual(['INSERT']);
    });
  });
});

/** One table of the operational list: its row, its operational change, and another change. */
interface OperationalCase {
  table: string;
  key: string;
  insert: string;
  operational: string;
  operationalColumns: string[];
  other: string;
  otherColumn: string;
}

const OPERATIONAL_CASES: OperationalCase[] = [
  {
    table: 'shop_payment',
    key: 'id',
    insert: `INSERT INTO shop_payment (id, status, next_settle_at) VALUES ($1, 'open', '${T}')`,
    operational: `next_settle_at = '${LATER}', next_history_at = '${LATER}'`,
    operationalColumns: ['next_history_at', 'next_settle_at'],
    other: `status = 'paid'`,
    otherColumn: 'status',
  },
  {
    table: 'wallet_transfer',
    key: 'id',
    insert: `INSERT INTO wallet_transfer VALUES ($1::text, 'pending', '${T}')`,
    operational: `last_seen_at = '${LATER}'`,
    operationalColumns: ['last_seen_at'],
    other: `status = 'completed'`,
    otherColumn: 'status',
  },
  {
    table: 'push_outbox',
    key: 'id',
    insert: `INSERT INTO push_outbox (id, status, endpoint) VALUES ($1, 'pending', 'https://push.test/x')`,
    operational: `claimed_until = '${LATER}'`,
    operationalColumns: ['claimed_until'],
    other: `attempts = attempts + 1`,
    otherColumn: 'attempts',
  },
  {
    table: 'message',
    key: 'id',
    insert: `INSERT INTO message (id, text, photo) VALUES ($1, 'hello', '\\x0102'::bytea)`,
    operational: `claimed_until = '${LATER}'`,
    operationalColumns: ['claimed_until'],
    other: `text = 'edited'`,
    otherColumn: 'text',
  },
  {
    table: 'conversation_message',
    key: 'id',
    insert: `INSERT INTO conversation_message (id, text) VALUES ($1, 'hi')`,
    operational: `claimed_until = '${LATER}'`,
    operationalColumns: ['claimed_until'],
    other: `text = 'hi there'`,
    otherColumn: 'text',
  },
  {
    table: 'shop_identity',
    key: 'message_id',
    insert: `INSERT INTO shop_identity (message_id, ocp_place_pending) VALUES ($1, true)`,
    operational: `ocp_place_claimed_until = '${LATER}', ocp_place_claim = ocp_place_claim + 1,
      ocp_photos_claimed_until = '${LATER}', ocp_photos_claim = ocp_photos_claim + 1`,
    operationalColumns: [
      'ocp_photos_claim',
      'ocp_photos_claimed_until',
      'ocp_place_claim',
      'ocp_place_claimed_until',
    ],
    other: `ocp_place_pending = false`,
    otherColumn: 'ocp_place_pending',
  },
];

describe('A2: operational columns', () => {
  for (const entry of OPERATIONAL_CASES) {
    test(`${entry.table}: only operational writes no row; with another column one full row; another column alone one row`, async () => {
      await withLog(async (client) => {
        const id = crypto.randomUUID();
        await client.execute(entry.insert, [id]);
        const where = `WHERE ${entry.key}::text = $1`;
        const inserted = await logRows(client, entry.table);
        expect(inserted.map((row) => row.op)).toEqual(['INSERT']);

        await client.execute(`UPDATE ${entry.table} SET ${entry.operational} ${where}`, [id]);
        expect(await logRows(client, entry.table)).toHaveLength(1);

        // Operational and another column: one row with both changes in full.
        await client.execute(`UPDATE ${entry.table} SET ${entry.operational} ${where}`, [id]);
        await client.execute(
          `UPDATE ${entry.table} SET ${entry.other}, ${entry.operationalColumns[0]} = ${
            entry.operationalColumns[0]?.endsWith('_claim') === true
              ? `${entry.operationalColumns[0]} + 1`
              : `'2026-12-06T11:00:00Z'`
          } ${where}`,
          [id],
        );
        const both = await logRows(client, entry.table);
        expect(both.map((row) => row.op)).toEqual(['INSERT', 'UPDATE']);
        const [changed] = await client.query<{ changed: string[] }>(
          'SELECT db_change_changed_columns($1::text::jsonb, $2::text::jsonb) AS changed',
          [both[1]?.before, both[1]?.after],
        );
        expect(changed?.changed).toEqual(
          [entry.otherColumn, entry.operationalColumns[0] ?? ''].sort(),
        );

        // Another column alone: one row.
        await client.execute(`UPDATE ${entry.table} SET ${entry.other} ${where}`, [id]);
        const otherAlone = await logRows(client, entry.table);
        // `other` may set the same value again (a no-op is not logged), so
        // change it relative to the current row when it is a counter.
        if (entry.otherColumn === 'attempts') {
          expect(otherAlone).toHaveLength(3);
        } else {
          await client.execute(
            `UPDATE ${entry.table} SET ${entry.otherColumn} = ${
              entry.otherColumn === 'ocp_place_pending' ? 'true' : `'third'`
            } ${where}`,
            [id],
          );
          expect(await logRows(client, entry.table)).toHaveLength(3);
        }
      });
    });
  }

  test('a table outside the list logs a change of any column', async () => {
    await withLog(async (client) => {
      const id = crypto.randomUUID();
      await client.execute(`INSERT INTO funding_grant VALUES ($1, 'pending')`, [id]);
      await client.execute(`UPDATE funding_grant SET status = 'withdrawn' WHERE account_id = $1`, [
        id,
      ]);
      expect((await logRows(client, 'funding_grant')).map((row) => row.op)).toEqual([
        'INSERT',
        'UPDATE',
      ]);
      // The app-report watermark is not our poller, so it is not operational.
      await client.execute(`INSERT INTO wallet_payment VALUES ($1::text, 'pending', '${T}')`, [id]);
      await client.execute(
        `UPDATE wallet_payment SET last_observed_at = '${LATER}' WHERE id = $1::text`,
        [id],
      );
      expect((await logRows(client, 'wallet_payment')).map((row) => row.op)).toEqual([
        'INSERT',
        'UPDATE',
      ]);
    });
  });
});

/** Insert one `db_change` row as stored history and return its id. */
async function seed(
  client: SqlClient,
  row: { table: string; op: string; before: unknown; after: unknown; at?: string },
): Promise<string> {
  const [inserted] = await client.query<{ id: string }>(
    `INSERT INTO db_change (table_name, op, before, after, at)
     VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb, COALESCE($5::timestamptz, clock_timestamp()))
     RETURNING id::text`,
    [
      row.table,
      row.op,
      row.before === null ? null : JSON.stringify(row.before),
      row.after === null ? null : JSON.stringify(row.after),
      row.at ?? null,
    ],
  );
  return inserted?.id ?? '';
}

interface Seeded {
  removed: string[];
}

/** History with every removed class of C1 and several kept classes. */
async function seedHistory(client: SqlClient): Promise<Seeded> {
  const removed: string[] = [];
  const present = crypto.randomUUID();
  const gone = crypto.randomUUID();
  await client.execute(`INSERT INTO api_log VALUES ($1, '/kept-source')`, [present]);
  // Log tables: INSERT with the source row present (removed) or gone (kept).
  removed.push(
    await seed(client, {
      table: 'api_log',
      op: 'INSERT',
      before: null,
      after: { id: present, path: '/kept-source' },
    }),
  );
  await seed(client, {
    table: 'api_log',
    op: 'INSERT',
    before: null,
    after: { id: gone, path: '/gone' },
  });
  const diag = crypto.randomUUID();
  await client.execute(`INSERT INTO diagnostic_event VALUES ($1, 'e')`, [diag]);
  removed.push(
    await seed(client, {
      table: 'diagnostic_event',
      op: 'INSERT',
      before: null,
      after: { id: diag, event: 'e' },
    }),
  );
  const snap = crypto.randomUUID();
  await client.execute(`INSERT INTO wallet_balance_snapshot VALUES ($1, 21)`, [snap]);
  removed.push(
    await seed(client, {
      table: 'wallet_balance_snapshot',
      op: 'INSERT',
      before: null,
      after: { id: snap, balance_sats: 21 },
    }),
  );
  // A malformed key is kept.
  await seed(client, {
    table: 'wallet_balance_snapshot',
    op: 'INSERT',
    before: null,
    after: { id: 'not-a-uuid', balance_sats: 1 },
  });
  // UPDATE and DELETE of a log table are kept.
  await seed(client, {
    table: 'api_log',
    op: 'UPDATE',
    before: { id: present, path: '/a' },
    after: { id: present, path: '/kept-source' },
  });
  await seed(client, {
    table: 'api_log',
    op: 'DELETE',
    before: { id: gone, path: '/gone' },
    after: null,
  });

  // Operational-only UPDATEs (removed) and mixed ones (kept).
  const pay = crypto.randomUUID();
  removed.push(
    await seed(client, {
      table: 'shop_payment',
      op: 'UPDATE',
      before: { id: pay, status: 'open', next_settle_at: T },
      after: { id: pay, status: 'open', next_settle_at: LATER },
    }),
  );
  await seed(client, {
    table: 'shop_payment',
    op: 'UPDATE',
    before: { id: pay, status: 'open', next_settle_at: LATER },
    after: { id: pay, status: 'paid', next_settle_at: null },
  });
  await seed(client, {
    table: 'shop_payment',
    op: 'UPDATE',
    before: { id: pay, status: 'paid', history_offset: 0 },
    after: { id: pay, status: 'paid', history_offset: 50 },
  });
  const ref = { unchanged: true, sha256: 'ab'.repeat(32), bytes: 2 };
  removed.push(
    await seed(client, {
      table: 'message',
      op: 'UPDATE',
      before: { id: pay, text: 't', photo: ref, claimed_until: null },
      after: { id: pay, text: 't', photo: ref, claimed_until: LATER },
    }),
  );
  await seed(client, {
    table: 'message',
    op: 'UPDATE',
    before: { id: pay, text: 't', photo: ref, claimed_until: LATER },
    after: { id: pay, text: 'u', photo: ref, claimed_until: LATER },
  });
  removed.push(
    await seed(client, {
      table: 'push_outbox',
      op: 'UPDATE',
      before: { id: pay, endpoint: 'cd'.repeat(32), claimed_until: null },
      after: { id: pay, endpoint: 'cd'.repeat(32), claimed_until: LATER },
    }),
  );
  removed.push(
    await seed(client, {
      table: 'wallet_transfer',
      op: 'UPDATE',
      before: { id: 'w', status: 'pending', last_seen_at: T },
      after: { id: 'w', status: 'pending', last_seen_at: LATER },
    }),
  );
  // A wallet_payment last_observed_at change (app-report watermark) is not on the list: kept.
  await seed(client, {
    table: 'wallet_payment',
    op: 'UPDATE',
    before: { id: 'p', status: 'pending', last_observed_at: T },
    after: { id: 'p', status: 'pending', last_observed_at: LATER },
  });
  removed.push(
    await seed(client, {
      table: 'conversation_message',
      op: 'UPDATE',
      before: { id: pay, text: 'x', claimed_until: null },
      after: { id: pay, text: 'x', claimed_until: LATER },
    }),
  );
  removed.push(
    await seed(client, {
      table: 'shop_identity',
      op: 'UPDATE',
      before: {
        message_id: pay,
        ocp_place_claim: 1,
        ocp_place_claimed_until: T,
        ocp_place_pending: true,
      },
      after: {
        message_id: pay,
        ocp_place_claim: 2,
        ocp_place_claimed_until: LATER,
        ocp_place_pending: true,
      },
    }),
  );
  await seed(client, {
    table: 'shop_identity',
    op: 'UPDATE',
    before: { message_id: pay, ocp_place_claim: 2, ocp_place_pending: true },
    after: { message_id: pay, ocp_place_claim: 2, ocp_place_pending: false },
  });
  // A wallet_token_transaction last_seen_at change is not on the list: kept.
  await seed(client, {
    table: 'wallet_token_transaction',
    op: 'UPDATE',
    before: { h: 'x', last_seen_at: T },
    after: { h: 'x', last_seen_at: LATER },
  });

  // nostr_zap_receipt payer flips in the window: first and last per receipt stay.
  const payer = crypto.randomUUID();
  const flip = (event: string, from: string | null, to: string | null, at: string) =>
    seed(client, {
      table: 'nostr_zap_receipt',
      op: 'UPDATE',
      before: { event_id: event, payer_account_id: from, comment: 'c' },
      after: { event_id: event, payer_account_id: to, comment: 'c' },
      at,
    });
  await flip('ev-a', null, payer, '2026-09-14T00:00:00Z');
  removed.push(await flip('ev-a', payer, null, '2026-09-20T00:00:00Z'));
  removed.push(await flip('ev-a', null, payer, '2026-10-01T00:00:00Z'));
  await flip('ev-a', payer, null, '2026-11-10T23:59:59Z');
  await flip('ev-b', null, payer, '2026-10-02T00:00:00Z');
  // A receipt whose sets and clears involve two accounts keeps every row.
  const other = crypto.randomUUID();
  await flip('ev-c', null, payer, '2026-09-15T00:00:00Z');
  await flip('ev-c', payer, null, '2026-09-16T00:00:00Z');
  await flip('ev-c', null, other, '2026-09-17T00:00:00Z');
  await flip('ev-c', other, null, '2026-09-18T00:00:00Z');
  await flip('ev-c', null, payer, '2026-09-19T00:00:00Z');
  // An account merge moves the payer from one account to another: kept.
  await flip('ev-a', payer, crypto.randomUUID(), '2026-10-03T00:00:00Z');
  // Outside the window: kept.
  await flip('ev-a', null, payer, '2026-11-11T00:00:00Z');
  await flip('ev-a', payer, null, '2026-09-13T23:59:59Z');
  // Payer and comment together: kept.
  await seed(client, {
    table: 'nostr_zap_receipt',
    op: 'UPDATE',
    before: { event_id: 'ev-a', payer_account_id: null, comment: 'c' },
    after: { event_id: 'ev-a', payer_account_id: payer, comment: 'd' },
    at: '2026-10-05T00:00:00Z',
  });
  // Business rows: kept.
  await seed(client, {
    table: 'funding_grant',
    op: 'UPDATE',
    before: { account_id: payer, status: 'pending' },
    after: { account_id: payer, status: 'withdrawn' },
  });
  await seed(client, {
    table: 'account',
    op: 'INSERT',
    before: null,
    after: { id: payer, name: 'Ada' },
  });
  return { removed };
}

describe('C: one-time cleanup of the stored history', () => {
  test('removes exactly the C1 rows, keeps every other row byte for byte, and restores the table', async () => {
    await withLog(async (client) => {
      const { removed } = await seedHistory(client);
      const role = `dbch_reader_${crypto.randomUUID().slice(0, 8)}`;
      await client.execute(`CREATE ROLE ${role}`);
      try {
        await client.execute(`GRANT SELECT ON db_change TO ${role}`);
        const before = await logRows(client);
        const [maxRow] = await client.query<{ max: string }>(
          'SELECT max(id)::text AS max FROM db_change',
        );
        const formerMax = maxRow?.max ?? '0';
        const result = await compactDbChangeHistory(client, { batchIds: 3 });
        expect(result.status).toBe('compacted');
        const after = await logRows(client);
        const removedSet = new Set(removed);
        expect(after).toEqual(before.filter((row) => !removedSet.has(row.id)));
        const total = (key: 'before' | 'kept' | 'removed'): number =>
          result.classes.reduce((sum, entry) => sum + entry[key], 0);
        expect(total('before')).toBe(before.length);
        expect(total('removed')).toBe(removed.length);
        expect(total('kept')).toBe(after.length);
        expect(result.classes).toContainEqual({
          tableName: 'nostr_zap_receipt',
          op: 'UPDATE',
          before: 14,
          kept: 12,
          removed: 2,
        });

        // The table is restored exactly: names, sequence, triggers, privileges, marker.
        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'db_change' ORDER BY indexname`,
        );
        expect(indexes.map((row) => row.indexname)).toEqual([
          'db_change_at_idx',
          'db_change_pkey',
          'db_change_table_at_idx',
        ]);
        const [owned] = await client.query<{ seq: string | null }>(
          `SELECT pg_get_serial_sequence('public.db_change', 'id') AS seq`,
        );
        expect(owned?.seq).toBe('public.db_change_id_seq');
        const triggers = await client.query<{ tgname: string }>(
          `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.db_change'::regclass AND NOT tgisinternal ORDER BY tgname`,
        );
        expect(triggers.map((row) => row.tgname)).toEqual([
          'db_change_immutable',
          'db_change_no_truncate',
        ]);
        const [grant] = await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege($1, 'public.db_change', 'SELECT') AS ok`,
          [role],
        );
        expect(grant?.ok).toBe(true);
        const [retired] = await client.query<{ gone: boolean }>(
          `SELECT to_regclass('public.db_change_retired') IS NULL AND to_regclass('public.db_change_compact') IS NULL AS gone`,
        );
        expect(retired?.gone).toBe(true);
        const [comment] = await client.query<{ c: string }>(
          `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
        );
        expect(comment?.c).toBe(DB_CHANGE_COMPACTED_MARKER);
        const [check] = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_constraint WHERE conrelid = 'public.db_change'::regclass AND conname = 'db_change_op_check'`,
        );
        expect(check?.n).toBe('1');

        // Append-only again.
        for (const statement of [
          'UPDATE db_change SET op = op',
          'DELETE FROM db_change',
          'TRUNCATE db_change',
        ]) {
          await expect(client.execute(statement)).rejects.toThrow('db_change is append-only');
        }
        // New rows continue above the former maximum.
        await client.execute(`INSERT INTO funding_grant VALUES ($1, 'pending')`, [
          crypto.randomUUID(),
        ]);
        const [newest] = await client.query<{ id: string }>(
          `SELECT max(id)::text AS id FROM db_change`,
        );
        expect(BigInt(newest?.id ?? '0')).toBeGreaterThan(BigInt(formerMax));

        // A second run reads only the marker and changes nothing.
        const reads: string[] = [];
        const counting: SqlClient = {
          query: (text, params) => {
            reads.push(text);
            return client.query(text, params);
          },
          execute: (text, params) => {
            reads.push(text);
            return client.execute(text, params);
          },
          transaction: async () => {
            throw new Error('no transaction expected');
          },
        };
        const snapshot = await logRows(client);
        expect(await compactDbChangeHistory(counting)).toEqual({
          status: 'already',
          classes: [],
          lockMs: 0,
        });
        expect(reads).toHaveLength(1);
        expect(await logRows(client)).toEqual(snapshot);
        // A third migrate keeps the marker and the rows.
        await migrateDbChangeSchema(client);
        expect(await logRows(client)).toEqual(snapshot);
      } finally {
        await client.execute(`DROP OWNED BY ${role}`);
        await client.execute(`DROP ROLE ${role}`);
      }
    });
  });

  test('keeps the owner of a db_change that another role owns, with its sequence', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      const owner = `dbch_owner_${crypto.randomUUID().slice(0, 8)}`;
      await client.execute(`CREATE ROLE ${owner}`);
      try {
        // Moves the owned sequence along with the table.
        await client.execute(`ALTER TABLE db_change OWNER TO ${owner}`);
        const result = await compactDbChangeHistory(client, { batchIds: 3 });
        expect(result.status).toBe('compacted');
        const [owned] = await client.query<{ table_owner: string; seq_owner: string; seq: string }>(
          `SELECT pg_get_userbyid(t.relowner) AS table_owner, pg_get_userbyid(s.relowner) AS seq_owner,
             pg_get_serial_sequence('public.db_change', 'id') AS seq
           FROM pg_class t, pg_class s
           WHERE t.oid = 'public.db_change'::regclass AND s.oid = 'public.db_change_id_seq'::regclass`,
        );
        expect(owned).toEqual({
          table_owner: owner,
          seq_owner: owner,
          seq: 'public.db_change_id_seq',
        });
      } finally {
        await client.execute(`DROP OWNED BY ${owner}`);
        await client.execute(`DROP ROLE ${owner}`);
      }
    });
  });

  test('keeps every row written while the copy runs', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      for (let i = 0; i < 200; i += 1) {
        await seed(client, {
          table: 'funding_grant',
          op: 'UPDATE',
          before: { account_id: `a${i}`, status: 'pending' },
          after: { account_id: `a${i}`, status: 'trial' },
        });
      }
      const id = crypto.randomUUID();
      await client.execute(`INSERT INTO funding_grant VALUES ($1, 'w0')`, [id]);
      let writes = 0;
      let stop = false;
      const writer = (async () => {
        while (!stop) {
          writes += 1;
          await client.execute(`UPDATE funding_grant SET status = $2 WHERE account_id = $1`, [
            id,
            `w${writes}`,
          ]);
        }
      })();
      const result = await compactDbChangeHistory(client, { batchIds: 1 });
      stop = true;
      await writer;
      expect(result.status).toBe('compacted');
      expect(writes).toBeGreaterThan(0);
      const [logged] = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM db_change
         WHERE table_name = 'funding_grant' AND op = 'UPDATE' AND after ->> 'account_id' = $1`,
        [id],
      );
      expect(Number(logged?.n)).toBe(writes);
    });
  });

  test('waits for a transaction that holds a lower id, and gives up without a change when it does not end', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      const before = await logRows(client);
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const open = client.transaction!(async (tx) => {
        await tx.execute(`INSERT INTO funding_grant VALUES ($1, 'late')`, [crypto.randomUUID()]);
        holding();
        await released;
      });
      await held;
      try {
        // A newer committed row lies above the open transaction's id.
        await client.execute(`INSERT INTO funding_grant VALUES ($1, 'newer')`, [
          crypto.randomUUID(),
        ]);
        let clock = 0;
        const gaveUp = await compactDbChangeHistory(client, {
          settleWaitMs: 1_000,
          now: () => clock,
          sleep: async () => {
            clock += 600;
          },
        });
        expect(gaveUp.status).toBe('waiting');
        expect((await logRows(client)).slice(0, before.length)).toEqual(before);
        const [noMarker] = await client.query<{ c: string | null }>(
          `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
        );
        expect(noMarker?.c).toBeNull();

        let polls = 0;
        const run = compactDbChangeHistory(client, {
          sleep: async () => {
            polls += 1;
            if (polls === 2) release();
            await new Promise((resolve) => setTimeout(resolve, 20));
          },
        });
        expect((await run).status).toBe('compacted');
        await open;
        expect(polls).toBeGreaterThanOrEqual(2);
        const late = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM db_change WHERE table_name = 'funding_grant' AND after ->> 'status' IN ('late', 'newer')`,
        );
        expect(late[0]?.n).toBe('2');
      } finally {
        release();
        await open;
      }
    });
  });

  test('a cleanup that starts while another boot migrates waits for that boot, and writes never queue', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      // Process B: past its lock, in the middle of its migrations.
      const releaseBoot = await holdDbChangeBootLock(client);
      let finished = false;
      const cleanup = compactDbChangeHistory(client).then((result) => {
        finished = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(finished).toBe(false);
      // The cleanup has not started the copy: no attempt marker, no lock on db_change.
      const [comment] = await client.query<{ c: string | null }>(
        `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
      );
      expect(comment?.c).toBeNull();
      // B's DDL on db_change and on a log table, and ordinary writes, all pass at once.
      const started = Date.now();
      await client.execute('ALTER TABLE api_log ADD COLUMN IF NOT EXISTS boot_probe text');
      await migrateDbChangeSchema(client);
      await client.execute(`INSERT INTO funding_grant VALUES ($1, 'during')`, [
        crypto.randomUUID(),
      ]);
      expect(Date.now() - started).toBeLessThan(5_000);
      await releaseBoot();
      expect((await cleanup).status).toBe('compacted');
    });
  });

  test('a boot that starts while a cleanup runs waits before its DDL, while writes go on', async () => {
    await withLog(async (client) => {
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      // Stands in for the cleanup of another process: its lock and its ACCESS SHARE on db_change.
      const cleanup = client.transaction!(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock($1)', [2_112_026_120_601]);
        await tx.query('SELECT count(*) FROM db_change');
        holding();
        await released;
      });
      await held;
      const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        let passed = false;
        const boot = holdDbChangeBootLock(client).then((releaseBoot) => {
          passed = true;
          return releaseBoot;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(passed).toBe(false);
        // Writers are not blocked meanwhile.
        await client.execute(`INSERT INTO funding_grant VALUES ($1, 'during')`, [
          crypto.randomUUID(),
        ]);
        release();
        await cleanup;
        await (
          await boot
        )();
        expect(passed).toBe(true);
        expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
          'db_change.compaction.boot_waits',
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  test('gives way before the marker to DDL of a process without the boot key, and runs again later', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      const before = await logRows(client);
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      // An open writer keeps the cleanup in its writer wait.
      const open = client.transaction!(async (tx) => {
        await tx.execute(`INSERT INTO funding_grant VALUES ($1, 'late')`, [crypto.randomUUID()]);
        holding();
        await released;
      });
      await held;
      // Stands in for the DDL of an older release: it takes no boot key.
      let oldBoot: Promise<void> | undefined;
      let polls = 0;
      try {
        const result = await compactDbChangeHistory(client, {
          sleep: async () => {
            polls += 1;
            if (polls === 1) {
              oldBoot = client.transaction!(async (tx) => {
                await tx.execute('LOCK TABLE db_change IN ACCESS EXCLUSIVE MODE');
              });
              await new Promise((resolve) => setTimeout(resolve, 300));
              release();
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          },
        });
        expect(result.status).toBe('waiting');
        // The waiting DDL went through once the cleanup gave way.
        await oldBoot;
        await open;
        expect((await logRows(client)).slice(0, before.length)).toEqual(before);
        const [comment] = await client.query<{ c: string | null }>(
          `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
        );
        expect(comment?.c).toBeNull();
        expect((await compactDbChangeHistory(client)).status).toBe('compacted');
      } finally {
        release();
        await open;
        await oldBoot;
      }
    });
  });

  test('gives way between batches to a lock request on db_change, leaving only the attempt marker', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      await client.execute(
        `INSERT INTO db_change (table_name, op, before, after)
         SELECT 'funding_grant', 'UPDATE', jsonb_build_object('s', 'a'), jsonb_build_object('s', 'b')
         FROM generate_series(1, 100000)`,
      );
      const before = await logRows(client);
      const cleanup = compactDbChangeHistory(client, { batchIds: 10 });
      // Once the marker is committed, the copy runs its batches.
      for (;;) {
        const [comment] = await client.query<{ c: string | null }>(
          `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
        );
        if (comment?.c === DB_CHANGE_COMPACTION_ATTEMPT_MARKER) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const oldBoot = client.transaction!(async (tx) => {
        await tx.execute('LOCK TABLE db_change IN ACCESS EXCLUSIVE MODE');
      });
      expect((await cleanup).status).toBe('waiting');
      await oldBoot;
      expect(await logRows(client)).toEqual(before);
      expect(
        (
          await client.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_tables WHERE tablename = 'db_change_compact'`,
          )
        )[0]?.n,
      ).toBe('0');
      expect((await compactDbChangeHistory(client)).status).toBe('attempted');
    });
  });

  test('gives way between batches to a REINDEX of an index it reads, leaving only the attempt marker', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      await client.execute(
        `INSERT INTO db_change (table_name, op, before, after)
         SELECT 'funding_grant', 'UPDATE', jsonb_build_object('s', 'a'), jsonb_build_object('s', 'b')
         FROM generate_series(1, 100000)`,
      );
      const before = await logRows(client);
      const cleanup = compactDbChangeHistory(client, { batchIds: 10 });
      for (;;) {
        const [comment] = await client.query<{ c: string | null }>(
          `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
        );
        if (comment?.c === DB_CHANGE_COMPACTION_ATTEMPT_MARKER) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // The marker is committed before the cleanup first reads db_change, and
      // only that read takes its lock on db_change_pkey. A REINDEX sent in
      // between takes the index first and runs unblocked (the cleanup then
      // waits and compacts), so send it once the cleanup holds the index.
      for (;;) {
        const [held] = await client.query<{ held: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_locks
             WHERE relation = 'db_change_pkey'::regclass AND granted AND pid <> pg_backend_pid()
           ) AS held`,
        );
        if (held?.held === true) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // The batches read db_change through its primary key: an operator's
      // REINDEX of that index waits for the cleanup, which gives way.
      const reindex = client.execute('REINDEX INDEX db_change_pkey');
      expect((await cleanup).status).toBe('waiting');
      await reindex;
      expect(await logRows(client)).toEqual(before);
      expect((await compactDbChangeHistory(client)).status).toBe('attempted');
    });
  });

  test('gives way after the last batch, before the next exclusive-lock attempt, leaving only the attempt marker', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      await client.execute(
        `INSERT INTO db_change (table_name, op, before, after)
         SELECT 'funding_grant', 'UPDATE', jsonb_build_object('s', 'a'), jsonb_build_object('s', 'b')
         FROM generate_series(1, 20000)`,
      );
      const cleanup = compactDbChangeHistory(client, {
        batchIds: 10,
        sleep: async () => undefined,
      });
      const marker = async (): Promise<string | null | undefined> =>
        (
          await client.query<{ c: string | null }>(
            `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
          )
        )[0]?.c;
      while ((await marker()) !== DB_CHANGE_COMPACTION_ATTEMPT_MARKER) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // A writer that starts during the batches keeps the exclusive lock from being granted.
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const writer = client.transaction!(async (tx) => {
        await tx.execute(`INSERT INTO funding_grant VALUES ($1, 'late')`, [crypto.randomUUID()]);
        holding();
        await released;
      });
      await held;
      let oldBoot: Promise<void> | undefined;
      try {
        // The cleanup is past its last batch once its own exclusive request waits.
        for (;;) {
          const [row] = await client.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_locks
             WHERE relation = 'public.db_change'::regclass AND mode = 'AccessExclusiveLock' AND NOT granted`,
          );
          if (row?.n === '1') break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        // DDL of a process without the boot key arrives in that phase.
        oldBoot = client.transaction!(async (tx) => {
          await tx.execute('LOCK TABLE db_change IN ACCESS EXCLUSIVE MODE');
        });
        expect((await cleanup).status).toBe('waiting');
        release();
        await writer;
        await oldBoot;
        expect(await marker()).toBe(DB_CHANGE_COMPACTION_ATTEMPT_MARKER);
        const [copyGone] = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_tables WHERE tablename = 'db_change_compact'`,
        );
        expect(copyGone?.n).toBe('0');
      } finally {
        release();
        await writer;
        await oldBoot;
      }
    });
  });

  test('gives way when the attempt marker waits past its lock timeout, without a marker', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      // A long lock holder that conflicts with COMMENT ON TABLE, as an autovacuum would.
      const holder = client.transaction!(async (tx) => {
        await tx.execute('LOCK TABLE db_change IN SHARE UPDATE EXCLUSIVE MODE');
        holding();
        await released;
      });
      await held;
      try {
        expect((await compactDbChangeHistory(client)).status).toBe('waiting');
        const [comment] = await client.query<{ c: string | null }>(
          `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
        );
        expect(comment?.c).toBeNull();
      } finally {
        release();
        await holder;
      }
      expect((await compactDbChangeHistory(client)).status).toBe('compacted');
    });
  });

  test('two cleanups at once: the second waits and then finds the work done', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      const [first, second] = await Promise.all([
        compactDbChangeHistory(client),
        compactDbChangeHistory(client),
      ]);
      expect([first.status, second.status].sort()).toEqual(['already', 'compacted']);
    });
  });

  test('a run that started the copy and did not finish is not repeated until an operator clears the attempt marker', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      await client.execute(
        `COMMENT ON TABLE db_change IS '${DB_CHANGE_COMPACTION_ATTEMPT_MARKER}'`,
      );
      const before = await logRows(client);
      expect(await compactDbChangeHistory(client)).toEqual({
        status: 'attempted',
        classes: [],
        lockMs: 0,
      });
      expect(await logRows(client)).toEqual(before);
      await client.execute('COMMENT ON TABLE db_change IS NULL');
      expect((await compactDbChangeHistory(client)).status).toBe('compacted');
    });
  });

  test('the attempt marker is committed before the copy, and a failed run leaves it and nothing else', async () => {
    await withLog(async (client) => {
      await seedHistory(client);
      const before = await logRows(client);
      // The copy fails: its new table already exists.
      await client.execute('CREATE TABLE db_change_compact (id bigint)');
      await expect(compactDbChangeHistory(client)).rejects.toThrow();
      await client.execute('DROP TABLE db_change_compact');
      expect(await logRows(client)).toEqual(before);
      const [comment] = await client.query<{ c: string }>(
        `SELECT obj_description('public.db_change'::regclass, 'pg_class') AS c`,
      );
      expect(comment?.c).toBe(DB_CHANGE_COMPACTION_ATTEMPT_MARKER);
      expect((await compactDbChangeHistory(client)).status).toBe('attempted');
    });
  });
});
