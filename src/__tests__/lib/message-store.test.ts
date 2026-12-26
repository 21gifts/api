import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { nip19 } from 'nostr-tools';
import type { SqlClient } from '@/lib/auth/sql';
import {
  forumContentFingerprint,
  unsignedNostrDefaults,
  type ForumPhoto,
  type MessageRow,
} from '@/lib/message';
import {
  collectingFiatCreditCurrency,
  InMemoryMessageStore,
  MESSAGE_SCHEMA_SQL,
  migrateMessageSchema,
  PostgresMessageStore,
  ZapIngestRecordError,
  type MessageInvoiceAttempt,
  type ZapIngestRow,
} from '@/lib/message-store';
import type { FiatAmounts } from '@/lib/money';
import { shopTextProblem } from '@/lib/shop-place';
import { resolveMediaDir, videoFilePath } from '@/lib/video';

describe('collectingFiatCreditCurrency', () => {
  it('names the currency of a repayable typed fiat ask that is not funded, and nothing else', () => {
    const credit = {
      goalRepayable: true as const,
      goalFundedAt: null,
      goalCurrency: 'CHF' as const,
      goalAmount: '100.00',
    };
    expect(collectingFiatCreditCurrency(credit)).toBe('CHF');
    expect(collectingFiatCreditCurrency({ ...credit, goalCurrency: 'PHP' })).toBe('PHP');
    // Funded (or closed, which stamps it too), not repayable, a bitcoin ask,
    // or no typed amount: no credit currency.
    expect(
      collectingFiatCreditCurrency({ ...credit, goalFundedAt: new Date('2026-11-01T00:00:00Z') }),
    ).toBeNull();
    expect(collectingFiatCreditCurrency({ ...credit, goalRepayable: null })).toBeNull();
    expect(collectingFiatCreditCurrency({ ...credit, goalCurrency: 'BTC' })).toBeNull();
    expect(collectingFiatCreditCurrency({ ...credit, goalAmount: null })).toBeNull();
    expect(collectingFiatCreditCurrency({})).toBeNull();
  });
});

class MockSql implements SqlClient {
  executes: { text: string; params: readonly unknown[] }[] = [];
  queries: { text: string; params: readonly unknown[] }[] = [];
  nextRows: unknown[] = [];
  queryQueue: unknown[][] = [];
  queryError: unknown | undefined;
  executeError: unknown | undefined;
  transaction?: <T>(run: (tx: SqlClient) => Promise<T>) => Promise<T>;

  async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
    this.queries.push({ text, params });
    if (this.queryError !== undefined) {
      throw this.queryError;
    }
    if (this.queryQueue.length > 0) {
      return this.queryQueue.shift() as T[];
    }
    return this.nextRows as T[];
  }

  async execute(text: string, params: readonly unknown[] = []): Promise<void> {
    this.executes.push({ text, params });
    if (this.executeError !== undefined) {
      throw this.executeError;
    }
  }
}

const EARLY: MessageRow = {
  id: 'a',
  accountId: 'acc',
  name: 'Ada',
  text: 'first',
  createdAt: new Date('2026-08-01T00:00:00.000Z'),
  hasPhoto: false,
  ...unsignedNostrDefaults(),
};

const LATE: MessageRow = {
  id: 'b',
  accountId: 'acc',
  name: 'Ada',
  text: 'second',
  createdAt: new Date('2026-08-02T00:00:00.000Z'),
  hasPhoto: false,
  ...unsignedNostrDefaults(),
};

const TIE_HIGH: MessageRow = {
  id: 'z',
  accountId: 'acc',
  name: 'Ada',
  text: 'tie-high',
  createdAt: new Date('2026-08-03T00:00:00.000Z'),
  hasPhoto: false,
  ...unsignedNostrDefaults(),
};

const TIE_LOW: MessageRow = {
  id: 'm',
  accountId: 'acc',
  name: 'Ada',
  text: 'tie-low',
  createdAt: new Date('2026-08-03T00:00:00.000Z'),
  hasPhoto: false,
  ...unsignedNostrDefaults(),
};

const JPEG: ForumPhoto = {
  contentType: 'image/jpeg',
  bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
};
const JPEG2: ForumPhoto = {
  contentType: 'image/jpeg',
  bytes: new Uint8Array([0xff, 0xd8, 0xff, 0x00]),
};

describe('MESSAGE_SCHEMA_SQL', () => {
  it('creates message with photo columns, Nostr columns, index, and additive ALTERs', () => {
    expect(MESSAGE_SCHEMA_SQL.at(-7)).toMatch(
      /ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS heart boolean NOT NULL DEFAULT false/,
    );
    expect(MESSAGE_SCHEMA_SQL.at(-8)).toMatch(
      /CREATE INDEX IF NOT EXISTS message_invoice_ok_payment_hash_idx\s+ON message_invoice \(payment_hash, created_at DESC, id DESC\)\s+WHERE result = 'ok'/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS first_post_free boolean/,
    );
    const schema = MESSAGE_SCHEMA_SQL.join('\n');
    expect(schema).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS message_invoice_repayment_part_description_uidx/,
    );
    expect(schema).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_closed_at timestamptz/,
    );
    expect(schema).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_debt_frozen boolean NOT NULL DEFAULT false/,
    );
    expect(schema).toMatch(/CREATE TABLE IF NOT EXISTS message_repayment_part/);
    expect(schema).toMatch(/CREATE TABLE IF NOT EXISTS message_credit_payer_snapshot/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS message_first_post_free_uidx\s+ON message \(account_id\)\s+WHERE first_post_free IS TRUE/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lat double precision/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lng double precision/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_label text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_street text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_house_number text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_postal_code text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_city text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_country text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_place_address_chk/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /place_street IS NULL AND place_house_number IS NULL AND place_postal_code IS NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /place_street IS NOT NULL AND place_house_number IS NOT NULL AND place_postal_code IS NOT NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS shop_account_id uuid REFERENCES account \(id\) ON DELETE SET NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /CREATE TABLE IF NOT EXISTS message_translation/i,
    );
    expect(MESSAGE_SCHEMA_SQL[0]).toMatch(/CREATE TABLE IF NOT EXISTS message/i);
    expect(MESSAGE_SCHEMA_SQL[0]).toMatch(/account_id uuid NOT NULL REFERENCES account/i);
    expect(MESSAGE_SCHEMA_SQL[0]).toMatch(/photo bytea/i);
    expect(MESSAGE_SCHEMA_SQL[0]).toMatch(/photo_content_type text/i);
    expect(MESSAGE_SCHEMA_SQL[1]).toMatch(/CREATE INDEX IF NOT EXISTS message_created_at_idx/i);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_feed_created_idx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_feed_popular_idx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /CREATE INDEX IF NOT EXISTS message_external_author_idx[\s\S]*lower\(author_pubkey\)[\s\S]*account_id IS NULL AND deleted_at IS NULL AND author_pubkey IS NOT NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS photo bytea/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS photo_content_type text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS photo_taken_at text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message_extra_photo ADD COLUMN IF NOT EXISTS photo_taken_at text/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/event_id/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/nostr_zap_receipt/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/payer_account_id uuid/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/payer_pubkey text/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/zap_request_id text/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/nostr_zap_receipt_request_uidx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS nostr_zapper/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /CREATE TABLE IF NOT EXISTS nostr_blocked_pubkey/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/gift_reply_id uuid REFERENCES message/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE nostr_zap_receipt ADD COLUMN IF NOT EXISTS comment text NOT NULL DEFAULT ''/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/nostr_zap_receipt_gift_reply_id_uidx/);
    const zapPaymentDdl = MESSAGE_SCHEMA_SQL.find((statement) =>
      statement.includes('CREATE TABLE IF NOT EXISTS nostr_zap_payment'),
    );
    expect(zapPaymentDdl).toMatch(/payment_hash text PRIMARY KEY/);
    expect(zapPaymentDdl).toMatch(/receipt_event_id text NOT NULL/);
    expect(zapPaymentDdl).toMatch(/created_at timestamptz NOT NULL/);
    expect(zapPaymentDdl).not.toMatch(/REFERENCES message/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS message_invoice/i);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS heart boolean NOT NULL DEFAULT false/,
    );
    // Nullable without default: rows before the column stay NULL, i.e. unchecked.
    expect(MESSAGE_SCHEMA_SQL).toContain(
      'ALTER TABLE message_invoice ADD COLUMN IF NOT EXISTS fiat_spot_checked boolean',
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /CREATE TABLE IF NOT EXISTS message_translation/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/source_sha256/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS nostr_zap_ingest/i);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_invoice_created_at_idx/i);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/nostr_zap_ingest_receipt_id_idx/i);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/parent_id/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/author_pubkey/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ALTER COLUMN account_id DROP NOT NULL/i,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_parent_id_idx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/lnurl_response/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/account_profile_message_id_fkey/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/ON DELETE SET NULL/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/account_profile_message_uidx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS deleted_at timestamptz/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS deleted_by uuid/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_nostr_event_unrepaired_idx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/content_fp/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/CREATE EXTENSION IF NOT EXISTS pgcrypto/);
    const schemaSql = MESSAGE_SCHEMA_SQL.join('\n');
    const dropTop = schemaSql.indexOf('DROP INDEX IF EXISTS message_live_top_content_fp_uidx');
    const dropReply = schemaSql.indexOf('DROP INDEX IF EXISTS message_live_reply_content_fp_uidx');
    const hashFill = schemaSql.indexOf('SET content_fp = encode(');
    const createTop = schemaSql.indexOf(
      'CREATE UNIQUE INDEX IF NOT EXISTS message_live_top_content_fp_uidx',
    );
    expect(dropTop).toBeGreaterThan(-1);
    expect(dropReply).toBeGreaterThan(dropTop);
    expect(hashFill).toBeGreaterThan(dropReply);
    expect(createTop).toBeGreaterThan(hashFill);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/digest\(photo, 'sha256'\)/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /digest\(photo, 'sha256'\)[\s\S]*?video_content_type IS NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/content_fp \|\| ':' \|\| message\.id::text/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).not.toMatch(/content_fp \|\| ':' \|\| id::text/);
    expect(
      MESSAGE_SCHEMA_SQL.filter((s) => s.includes('WITH ranked')).every((s) =>
        s.includes('message.id::text'),
      ),
    ).toBe(true);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_live_top_content_fp_uidx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_live_reply_content_fp_uidx/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_sats bigint/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lat double precision/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_lng double precision/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS place_label text/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS shop_account_id uuid REFERENCES account \(id\) ON DELETE SET NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_currency text/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/message_goal_currency_check/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_repayable boolean/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /DROP CONSTRAINT IF EXISTS message_goal_repayable_chk[\s\S]*ADD CONSTRAINT message_goal_repayable_chk\s+CHECK \(goal_repayable IS NOT TRUE OR \(parent_id IS NULL AND goal_sats IS NOT NULL\)\)/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS goal_term_days integer/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS received_sats bigint/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_usd numeric\(20, 2\)/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ADD COLUMN IF NOT EXISTS received_fiat_php numeric\(20, 2\)/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(/GREATEST\(m\.sats - src\.receipt_sats, 0\)/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).not.toMatch(/FROM message_invoice/);
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /UPDATE message SET received_sats = 0 WHERE received_sats IS NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ALTER COLUMN received_sats SET DEFAULT 0/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /ALTER TABLE message ALTER COLUMN received_sats SET NOT NULL/,
    );
    expect(MESSAGE_SCHEMA_SQL.join('\n')).toMatch(
      /DROP CONSTRAINT IF EXISTS message_goal_term_days_chk[\s\S]*ADD CONSTRAINT message_goal_term_days_chk\s+CHECK \(goal_term_days IS NULL OR \(goal_repayable IS TRUE AND goal_term_days BETWEEN 1 AND 3650\)\)/,
    );
    const recordedColumn = MESSAGE_SCHEMA_SQL.findIndex((statement) =>
      statement.includes('ADD COLUMN IF NOT EXISTS recorded_at'),
    );
    const fundedColumn = MESSAGE_SCHEMA_SQL.findIndex((statement) =>
      statement.includes('ADD COLUMN IF NOT EXISTS goal_funded_at'),
    );
    const closedColumn = MESSAGE_SCHEMA_SQL.findIndex((statement) =>
      statement.includes('ADD COLUMN IF NOT EXISTS goal_closed_at'),
    );
    const frozenColumn = MESSAGE_SCHEMA_SQL.findIndex((statement) =>
      statement.includes('ADD COLUMN IF NOT EXISTS goal_debt_frozen'),
    );
    const fundedBackfill = MESSAGE_SCHEMA_SQL.findIndex((statement) =>
      statement.includes('SET goal_funded_at = now()'),
    );
    const recordedBackfill = MESSAGE_SCHEMA_SQL.findIndex((statement) =>
      statement.includes('SET recorded_at = COALESCE(m.goal_funded_at, now())'),
    );
    expect(recordedColumn).toBeGreaterThan(-1);
    expect(fundedColumn).toBeGreaterThan(recordedColumn);
    expect(closedColumn).toBeGreaterThan(fundedColumn);
    expect(frozenColumn).toBeGreaterThan(closedColumn);
    expect(fundedBackfill).toBeGreaterThan(frozenColumn);
    expect(recordedBackfill).toBeGreaterThan(fundedBackfill);
    // The boot backfill only stamps a null goal_funded_at, with the shared
    // funded rule on stored totals, so a running plan never moves.
    const fundedBackfillSql = MESSAGE_SCHEMA_SQL[fundedBackfill] ?? '';
    expect(fundedBackfillSql).toMatch(/WHERE goal_repayable IS TRUE\s+AND goal_funded_at IS NULL/);
    expect(fundedBackfillSql).toContain("WHEN 'EUR' THEN COALESCE(message.fiat_eur, 0)\n");
    expect(fundedBackfillSql).toMatch(/>= ROUND\(message\.goal_amount, 2\)/);
    expect(fundedBackfillSql).toContain(
      'ELSE message.goal_sats IS NOT NULL AND message.goal_sats > 0 AND message.sats >= message.goal_sats',
    );
    expect(fundedBackfillSql).not.toMatch(/\$\d/);
    const repairSql = MESSAGE_SCHEMA_SQL.find((statement) => statement.includes('FROM pg_trigger'));
    expect(repairSql).toContain("tgname = 'trg_db_change'");
    expect(repairSql).toContain("jsonb_typeof(nostr_event) = 'string'");
    expect(repairSql).not.toContain('EXCEPTION WHEN others');
    expect(repairSql).not.toContain('EXCEPTION WHEN invalid_text_representation');
    expect(repairSql).toContain('EXCEPTION WHEN data_exception OR statement_too_complex THEN');
    expect(repairSql).toContain("unwrapped := (repair_row.nostr_event #>> '{}')::jsonb;");
    expect(repairSql).toContain('SET nostr_event = unwrapped');
    expect(repairSql).toContain('nostr_attempts = 0');
    expect(repairSql).toContain('CONTINUE;');
    expect(repairSql).toContain('AND nostr_event = repair_row.nostr_event');
    expect(repairSql).toMatch(
      /WHERE id = repair_row\.id[\s\S]*?jsonb_typeof\(nostr_event\) = 'string'[\s\S]*?AND nostr_event = repair_row\.nostr_event;/,
    );
    expect(repairSql).toMatch(
      /unwrapped := \(repair_row\.nostr_event #>> '\{\}'\)::jsonb;[\s\S]*?EXCEPTION WHEN data_exception OR statement_too_complex THEN[\s\S]*?CONTINUE;[\s\S]*?END;[\s\S]*?UPDATE message/,
    );
    expect(repairSql).not.toContain('repair_row.unwrapped_event');
    const messageEditDdl = MESSAGE_SCHEMA_SQL.find((statement) =>
      statement.includes('CREATE TABLE IF NOT EXISTS message_edit'),
    );
    const messageEditIndex = MESSAGE_SCHEMA_SQL.find((statement) =>
      statement.includes('CREATE INDEX IF NOT EXISTS message_edit_message_created_idx'),
    );
    expect(messageEditDdl).toMatch(/CREATE TABLE IF NOT EXISTS message_edit/);
    expect(messageEditDdl).toMatch(
      /CONSTRAINT message_edit_field_chk CHECK \(field IN \('text', 'place', 'shop_account'\)\)/,
    );
    expect(messageEditDdl).toMatch(/REFERENCES message \(id\) ON DELETE CASCADE/);
    expect(messageEditDdl).toMatch(/before jsonb NOT NULL/);
    expect(messageEditDdl).toMatch(/after jsonb NOT NULL/);
    expect(messageEditIndex).toMatch(/CREATE INDEX IF NOT EXISTS message_edit_message_created_idx/);
    expect(messageEditIndex).toMatch(/ON message_edit \(message_id, created_at DESC, id DESC\)/);
  });
});

describe('migrateMessageSchema', () => {
  it('runs every MESSAGE_SCHEMA_SQL statement', async () => {
    const sql = new MockSql();
    await migrateMessageSchema(sql);
    expect(sql.executes.map((e) => e.text)).toEqual([...MESSAGE_SCHEMA_SQL]);
  });
});

describe('post counts', () => {
  it('counts living notes and replies on the UTC day and skips hidden rows', async () => {
    const store = new InMemoryMessageStore([
      EARLY,
      { ...LATE, parentId: 'a' },
      { ...EARLY, id: 'hidden', deletedAt: new Date('2026-08-02T00:00:00.000Z') },
    ]);
    await expect(store.postCountsByUtcDay()).resolves.toEqual([
      { day: '2026-08-01', postCount: 1 },
      { day: '2026-08-02', postCount: 1 },
    ]);
  });

  it('asks Postgres for living rows only and does not split replies', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ day: '2026-08-01', post_count: '3' }];
    const rows = await new PostgresMessageStore(sql).postCountsByUtcDay();
    expect(rows).toEqual([{ day: '2026-08-01', postCount: 3 }]);
    const query = sql.queries[0]?.text ?? '';
    expect(query).toContain('deleted_at IS NULL');
    expect(query).not.toContain('parent_id');
  });
});

describe('InMemoryMessageStore', () => {
  it('lists nothing when constructed empty', async () => {
    expect(await new InMemoryMessageStore().listLatest(10)).toEqual([]);
  });

  it('create returns the existing row when the id is already stored', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    const again = await store.create({ ...EARLY, text: 'other' });
    expect(again.text).toBe('first');
    expect(await store.listDebug(10)).toHaveLength(1);
  });

  it('accountHasLivePost is false on an empty store', async () => {
    expect(await new InMemoryMessageStore().accountHasLivePost('acc', null)).toBe(false);
  });

  it('accountHasLivePost is true for a live top-level row by that account', async () => {
    expect(await new InMemoryMessageStore([EARLY]).accountHasLivePost('acc', null)).toBe(true);
  });

  it('accountHasLivePost is true for a live reply by that account', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, parentId: 'parent' }]);
    expect(await store.accountHasLivePost('acc', null)).toBe(true);
  });

  it('accountHasLivePost is false when only the excluded profile id is live', async () => {
    expect(await new InMemoryMessageStore([EARLY]).accountHasLivePost('acc', 'a')).toBe(false);
  });

  it('accountHasLivePost is true when the profile id plus a second live row exist', async () => {
    const store = new InMemoryMessageStore([EARLY, LATE]);
    expect(await store.accountHasLivePost('acc', 'a')).toBe(true);
  });

  it('accountHasLivePost is false when only a soft-deleted row exists', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, deletedAt: new Date('2026-08-02T00:00:00.000Z') },
    ]);
    expect(await store.accountHasLivePost('acc', null)).toBe(false);
  });

  it('accountHasLivePost is false for a Damus-only row', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, accountId: null }]);
    expect(await store.accountHasLivePost('acc', null)).toBe(false);
    expect(await store.accountHasLivePost('other', null)).toBe(false);
  });

  it('accountHasLivePost is false for another account live row', async () => {
    expect(await new InMemoryMessageStore([EARLY]).accountHasLivePost('other', null)).toBe(false);
  });

  it('accountHasTopLevelPost counts live and hidden top-level rows but not replies or the profile note', async () => {
    expect(await new InMemoryMessageStore().accountHasTopLevelPost('acc', null)).toBe(false);
    expect(await new InMemoryMessageStore([EARLY]).accountHasTopLevelPost('acc', null)).toBe(true);
    expect(await new InMemoryMessageStore([EARLY]).accountHasTopLevelPost('acc', 'a')).toBe(false);
    expect(await new InMemoryMessageStore([EARLY]).accountHasTopLevelPost('other', null)).toBe(
      false,
    );
    const replyOnly = new InMemoryMessageStore([{ ...EARLY, parentId: 'parent' }]);
    expect(await replyOnly.accountHasTopLevelPost('acc', null)).toBe(false);
    const hidden = new InMemoryMessageStore([EARLY]);
    await hidden.markDeleted('a', new Date('2026-08-05T00:00:00.000Z'), 'mod');
    expect(await hidden.accountHasTopLevelPost('acc', null)).toBe(true);
  });

  it('createFirstPost stores the first top-level note and refuses the next', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.createFirstPost(EARLY, null);
    expect(created?.id).toBe('a');
    expect(await store.createFirstPost(LATE, null)).toBeUndefined();
    expect(await store.getById('b')).toBeUndefined();
  });

  it('createFirstPost ignores the excluded profile note', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    expect((await store.createFirstPost(LATE, 'a'))?.id).toBe('b');
  });

  it('createFirstPost lets one of two concurrent calls through', async () => {
    const store = new InMemoryMessageStore();
    const results = await Promise.all([
      store.createFirstPost(EARLY, null),
      store.createFirstPost(LATE, null),
    ]);
    expect(results.filter((row) => row !== undefined)).toHaveLength(1);
    expect(await store.createFirstPost({ ...LATE, id: 'c' }, null)).toBeUndefined();
  });

  it('createFirstPost rejects a reply or a row without an account', async () => {
    const store = new InMemoryMessageStore();
    await expect(store.createFirstPost({ ...EARLY, parentId: 'p' }, null)).rejects.toThrow(
      'first post must be a top-level note of an account',
    );
    await expect(store.createFirstPost({ ...EARLY, accountId: null }, null)).rejects.toThrow(
      'first post must be a top-level note of an account',
    );
  });

  it('accountHasLiveTopLevelPost is false on an empty store', async () => {
    expect(await new InMemoryMessageStore().accountHasLiveTopLevelPost('acc', null)).toBe(false);
  });

  it('accountHasLiveTopLevelPost is true for a live top-level row by that account', async () => {
    expect(await new InMemoryMessageStore([EARLY]).accountHasLiveTopLevelPost('acc', null)).toBe(
      true,
    );
  });

  it('accountHasLiveTopLevelPost is false when only a live reply exists', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, parentId: 'parent' }]);
    expect(await store.accountHasLiveTopLevelPost('acc', null)).toBe(false);
  });

  it('accountHasLiveTopLevelPost is false when only the excluded profile id is live', async () => {
    expect(await new InMemoryMessageStore([EARLY]).accountHasLiveTopLevelPost('acc', 'a')).toBe(
      false,
    );
  });

  it('accountHasLiveTopLevelPost is true when the profile id plus a second live top-level row exist', async () => {
    const store = new InMemoryMessageStore([EARLY, LATE]);
    expect(await store.accountHasLiveTopLevelPost('acc', 'a')).toBe(true);
  });

  it('accountHasLiveTopLevelPost is false when the profile id plus only a live reply exist', async () => {
    const store = new InMemoryMessageStore([EARLY, { ...LATE, parentId: 'a' }]);
    expect(await store.accountHasLiveTopLevelPost('acc', 'a')).toBe(false);
  });

  it('accountHasLiveTopLevelPost is false when only a soft-deleted top-level row exists', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, deletedAt: new Date('2026-08-02T00:00:00.000Z') },
    ]);
    expect(await store.accountHasLiveTopLevelPost('acc', null)).toBe(false);
  });

  it('accountHasLiveTopLevelPost is false for a Damus-only row', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, accountId: null }]);
    expect(await store.accountHasLiveTopLevelPost('acc', null)).toBe(false);
    expect(await store.accountHasLiveTopLevelPost('other', null)).toBe(false);
  });

  it('accountHasLiveTopLevelPost is false for another account live top-level row', async () => {
    expect(await new InMemoryMessageStore([EARLY]).accountHasLiveTopLevelPost('other', null)).toBe(
      false,
    );
  });

  it('accountHasWelcomeGift finds a platform Welcome reply under the account notes', async () => {
    const store = new InMemoryMessageStore();
    expect(await store.accountHasWelcomeGift('acc', 'plat')).toBe(false);
    await store.create({ ...EARLY, id: 'note', accountId: 'acc' });
    await store.create({ ...EARLY, id: 'other-note', accountId: 'other' });
    await store.create({
      ...EARLY,
      id: 'daily',
      accountId: 'plat',
      parentId: 'note',
      text: 'daily',
    });
    await store.create({
      ...EARLY,
      id: 'stranger',
      accountId: 'x',
      parentId: 'note',
      text: 'Welcome',
    });
    await store.create({
      ...EARLY,
      id: 'elsewhere',
      accountId: 'plat',
      parentId: 'other-note',
      text: 'Welcome',
    });
    await store.create({ ...EARLY, id: 'top', accountId: 'plat', text: 'Welcome' });
    expect(await store.accountHasWelcomeGift('acc', 'plat')).toBe(false);
    await store.create({
      ...EARLY,
      id: 'welcome',
      accountId: 'plat',
      parentId: 'note',
      text: ' Welcome ',
    });
    await store.markDeleted('welcome', new Date(9), 'plat');
    expect(await store.accountHasWelcomeGift('acc', 'plat')).toBe(true);
    expect(await store.accountHasWelcomeGift('other', 'plat')).toBe(true);
  });

  it('latestLiveTopLevelMediaId returns the newest live top-level media id', async () => {
    const store = new InMemoryMessageStore();
    expect(await store.latestLiveTopLevelMediaId('acc')).toBeNull();
    await store.create({ ...EARLY, id: 'parent' });
    await store.create(
      {
        ...EARLY,
        id: 'reply-photo',
        parentId: 'parent',
        text: 'reply',
        createdAt: new Date(9),
      },
      JPEG,
    );
    await store.create(
      {
        ...EARLY,
        id: 'hidden-photo',
        text: 'hidden',
        createdAt: new Date(8),
      },
      JPEG,
    );
    await store.markDeleted('hidden-photo', new Date(8), 'staff');
    await store.create(
      {
        ...EARLY,
        id: 'other-photo',
        accountId: 'other',
        text: 'other',
        createdAt: new Date(7),
      },
      JPEG,
    );
    expect(await store.latestLiveTopLevelMediaId('acc')).toBeNull();
    await store.create(
      {
        ...EARLY,
        id: 'old-photo',
        text: 'old',
        createdAt: new Date(1),
      },
      JPEG,
    );
    await store.create({
      ...EARLY,
      id: 'new-text',
      text: 'later',
      createdAt: new Date(2),
      hasPhoto: false,
      hasVideo: false,
    });
    expect(await store.latestLiveTopLevelMediaId('acc')).toBe('old-photo');
    await store.create(
      {
        ...EARLY,
        id: 'new-photo',
        text: 'newer',
        createdAt: new Date(3),
      },
      JPEG,
    );
    expect(await store.latestLiveTopLevelMediaId('acc')).toBe('new-photo');
    await store.create(
      { ...EARLY, id: 'stills', text: 'stills', createdAt: new Date(4) },
      JPEG,
      undefined,
      [JPEG2],
    );
    expect(await store.latestLiveTopLevelMediaId('acc')).toBe('stills');
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await store.create(
      {
        ...EARLY,
        id: 'clip',
        text: 'clip',
        createdAt: new Date(5),
        hasVideo: true,
        videoContentType: 'video/mp4',
      },
      undefined,
      { contentType: 'video/mp4', bytes: mp4 },
    );
    expect(await store.latestLiveTopLevelMediaId('acc')).toBe('clip');
    const same = new Date(6);
    await store.create({ ...EARLY, id: 'tie-m', text: 'tie-m', createdAt: same }, JPEG);
    await store.create({ ...EARLY, id: 'tie-z', text: 'tie-z', createdAt: same }, JPEG2);
    expect(await store.latestLiveTopLevelMediaId('acc')).toBe('tie-z');
  });

  it('accountHasLiveTopLevelMediaPost is false on an empty store', async () => {
    expect(await new InMemoryMessageStore().accountHasLiveTopLevelMediaPost('acc', null)).toBe(
      false,
    );
  });

  it('accountHasLiveTopLevelMediaPost is false for a live text-only top-level row', async () => {
    expect(
      await new InMemoryMessageStore([EARLY]).accountHasLiveTopLevelMediaPost('acc', null),
    ).toBe(false);
  });

  it('accountHasLiveTopLevelMediaPost is true after create with photo 0', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY }, JPEG);
    expect(await store.accountHasLiveTopLevelMediaPost('acc', null)).toBe(true);
  });

  it('accountHasLiveTopLevelMediaPost is true after create with extra stills', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY }, JPEG, undefined, [JPEG2]);
    expect(await store.accountHasLiveTopLevelMediaPost('acc', null)).toBe(true);
  });

  it('accountHasLiveTopLevelMediaPost is true for a live top-level row with hasVideo', async () => {
    expect(
      await new InMemoryMessageStore([
        { ...EARLY, hasVideo: true },
      ]).accountHasLiveTopLevelMediaPost('acc', null),
    ).toBe(true);
  });

  it('accountHasLiveTopLevelMediaPost is false for a live reply even with photo', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'parent', text: 'parent' });
    await store.create({ ...LATE, parentId: 'parent' }, JPEG);
    expect(await store.accountHasLiveTopLevelMediaPost('acc', null)).toBe(false);
  });

  it('accountHasLiveTopLevelMediaPost is false when only the excluded profile id has media', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY }, JPEG);
    expect(await store.accountHasLiveTopLevelMediaPost('acc', 'a')).toBe(false);
  });

  it('accountHasLiveTopLevelMediaPost is false for soft-deleted top-level media', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY }, JPEG);
    await store.markDeleted('a', new Date('2026-08-02T00:00:00.000Z'), 'staff');
    expect(await store.accountHasLiveTopLevelMediaPost('acc', null)).toBe(false);
  });

  it('accountHasLiveTopLevelMediaPost is false for a Damus-only row', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, accountId: null }, JPEG);
    expect(await store.accountHasLiveTopLevelMediaPost('acc', null)).toBe(false);
    expect(await store.accountHasLiveTopLevelMediaPost('other', null)).toBe(false);
  });

  it('accountHasLiveTopLevelMediaPost is false for another account live top-level media', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY }, JPEG);
    expect(await store.accountHasLiveTopLevelMediaPost('other', null)).toBe(false);
  });

  it('countByAccount and member feeds are empty on an empty store', async () => {
    const store = new InMemoryMessageStore();
    expect(await store.countByAccount('acc')).toEqual({ postCount: 0, replyCount: 0 });
    expect(await store.listPostsByAccount('acc', 10)).toEqual([]);
    expect(await store.listRepliesByAccount('acc', 10)).toEqual([]);
  });

  it('countByAccount and member feeds keep only live rows for the asked account', async () => {
    const store = new InMemoryMessageStore([
      EARLY,
      { ...LATE, id: 'r-acc', parentId: 'a', text: 'reply' },
      { ...LATE, id: 'other-post', accountId: 'other', text: 'other' },
      { ...LATE, id: 'other-reply', accountId: 'other', parentId: 'a', text: 'other-reply' },
      {
        ...LATE,
        id: 'dead',
        text: 'hidden',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
      { ...LATE, id: 'damus', accountId: null, name: 'aabbccdd…8899', text: 'damus' },
    ]);
    expect(await store.countByAccount('acc')).toEqual({ postCount: 1, replyCount: 1 });
    expect((await store.listPostsByAccount('acc', 10)).map((row) => row.id)).toEqual(['a']);
    expect((await store.listRepliesByAccount('acc', 10)).map((row) => row.id)).toEqual(['r-acc']);
  });

  it('counts a profile note as a post', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, id: 'profile', parentId: null }]);
    expect(await store.countByAccount('acc')).toEqual({ postCount: 1, replyCount: 0 });
    expect((await store.listPostsByAccount('acc', 10)).map((row) => row.id)).toEqual(['profile']);
  });

  it('countAttributedReplies counts live attributed direct children', async () => {
    const zapperPubkey = 'aa'.repeat(32);
    const nonZapperPubkey = 'bb'.repeat(32);
    const store = new InMemoryMessageStore([
      EARLY,
      { ...LATE, id: 'other-parent', text: 'other parent' },
    ]);
    await store.create({
      ...LATE,
      id: 'r-member',
      parentId: 'a',
      text: 'member child',
    });
    await store.create({
      ...LATE,
      id: 'r-hidden',
      parentId: 'a',
      text: 'hidden child',
    });
    await store.markDeleted('r-hidden', new Date('2026-09-01T00:00:00.000Z'), 'staff');
    await store.create({
      ...LATE,
      id: 'r-orphan',
      parentId: 'a',
      accountId: null,
      authorPubkey: null,
      text: 'orphan',
    });
    await store.create({
      ...LATE,
      id: 'r-not-zapper',
      parentId: 'a',
      accountId: null,
      authorPubkey: nonZapperPubkey,
      text: 'not zapper',
    });
    await store.create({
      ...LATE,
      id: 'r-zapper',
      parentId: 'a',
      accountId: null,
      authorPubkey: zapperPubkey.toUpperCase(),
      text: 'zapper child',
    });
    await store.recordZapper(zapperPubkey, 'receipt-aa', new Date('2026-09-18T10:00:00Z'));
    await store.create({
      ...LATE,
      id: 'r-other',
      parentId: 'other-parent',
      text: 'other child',
    });
    await store.create({
      ...LATE,
      id: 'r-grand',
      parentId: 'r-member',
      text: 'grandchild',
    });
    expect(await store.countAttributedReplies('a')).toBe(2);
    expect(await store.countAttributedReplies('missing-id')).toBe(0);
  });

  it('listPostsByAccount is newest-first and honors limit', async () => {
    const store = new InMemoryMessageStore([EARLY, LATE, TIE_LOW, TIE_HIGH]);
    expect((await store.listPostsByAccount('acc', 10)).map((row) => row.id)).toEqual([
      'z',
      'm',
      'b',
      'a',
    ]);
    expect((await store.listPostsByAccount('acc', 1)).map((row) => row.id)).toEqual(['z']);
  });

  it('listRepliesByAccount is newest-first and honors limit', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-early',
      parentId: 'a',
      text: 'early',
      createdAt: new Date('2026-08-01T12:00:00.000Z'),
    });
    await store.create({
      ...LATE,
      id: 'r-late',
      parentId: 'a',
      text: 'late',
      createdAt: new Date('2026-08-01T13:00:00.000Z'),
    });
    const same = new Date('2026-08-01T14:00:00.000Z');
    await store.create({ ...LATE, id: 'rb', parentId: 'a', text: 'tie-b', createdAt: same });
    await store.create({ ...LATE, id: 'ra', parentId: 'a', text: 'tie-a', createdAt: same });
    expect((await store.listRepliesByAccount('acc', 10)).map((row) => row.id)).toEqual([
      'rb',
      'ra',
      'r-late',
      'r-early',
    ]);
    expect((await store.listRepliesByAccount('acc', 1)).map((row) => row.id)).toEqual(['rb']);
  });

  it('listPostsByAccount includes replyCount of live attributed children only', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({ ...LATE, id: 'r-member', parentId: 'a', text: 'member child' });
    await store.create({
      ...LATE,
      id: 'r-damus',
      parentId: 'a',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'damus child',
    });
    await store.create({
      ...LATE,
      id: 'r-external',
      parentId: 'a',
      accountId: null,
      authorPubkey: 'aa'.repeat(32),
      name: 'External',
      text: 'external child',
    });
    await store.create({
      ...LATE,
      id: 'r-hidden',
      parentId: 'a',
      text: 'hidden member',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.recordZapper('aa'.repeat(32), 'receipt-aa', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listPostsByAccount('acc', 10);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.replyCount).toBe(2);
  });

  it('assigns a member shop to the assignee and not to its author', async () => {
    const assigned = {
      ...EARLY,
      id: 'shop-assigned',
      accountId: 'author',
      text: 'Visit #21GiftsShop',
      shopAccount: { id: 'assignee', username: 'ada', name: 'Ada' },
    };
    const store = new InMemoryMessageStore([assigned]);
    expect(await store.countShopsByAccount('assignee')).toBe(1);
    expect(await store.countShopsByAccount('author')).toBe(0);
    expect((await store.listShopsByAccount('assignee', 10)).map((row) => row.id)).toEqual([
      'shop-assigned',
    ]);
    expect(await store.listShopsByAccount('author', 10)).toEqual([]);
  });

  it('assigns null and omitted shop accounts to the author only', async () => {
    const store = new InMemoryMessageStore([
      { ...LATE, id: 'shop-null', accountId: 'author', text: '#21GiftsShop!', shopAccount: null },
      { ...TIE_LOW, id: 'shop-omitted', accountId: 'author', text: '#21giftsshop' },
    ]);
    expect(await store.countShopsByAccount('author')).toBe(2);
    expect(await store.countShopsByAccount('assignee')).toBe(0);
    expect((await store.listShopsByAccount('author', 10)).map((row) => row.id)).toEqual([
      'shop-omitted',
      'shop-null',
    ]);
    expect(await store.listShopsByAccount('assignee', 10)).toEqual([]);
  });

  it('member shops enforce live top-level hashtag-token matching', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'shop-end', text: 'Open #21GiftsShop' },
      { ...LATE, id: 'shop-punctuation', text: '#21GiftsShop.' },
      { ...TIE_LOW, id: 'shop-case', text: '#21giftsshop' },
      {
        ...TIE_HIGH,
        id: 'shop-deleted',
        text: '#21GiftsShop',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
      { ...TIE_HIGH, id: 'shop-reply', text: '#21GiftsShop', parentId: 'shop-end' },
      { ...TIE_HIGH, id: 'shop-prefix', text: '#21GiftsShopper' },
      { ...TIE_HIGH, id: 'shop-no-hash', text: '21GiftsShop' },
    ]);
    expect(await store.countShopsByAccount('acc')).toBe(3);
    expect((await store.listShopsByAccount('acc', 10)).map((row) => row.id)).toEqual([
      'shop-case',
      'shop-punctuation',
      'shop-end',
    ]);
  });

  it('lists member shops newest-first with an id tie, limit, and attributed replyCount', async () => {
    const zapper = 'ab'.repeat(32);
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'shop-early', text: '#21GiftsShop' },
      { ...LATE, id: 'shop-late', text: '#21GiftsShop' },
      { ...TIE_LOW, id: 'shop-m', text: '#21GiftsShop' },
      { ...TIE_HIGH, id: 'shop-z', text: '#21GiftsShop' },
      { ...LATE, id: 'reply-member', parentId: 'shop-z', text: 'member child' },
      {
        ...LATE,
        id: 'reply-zapper',
        parentId: 'shop-z',
        accountId: null,
        authorPubkey: zapper.toUpperCase(),
        text: 'zapper child',
      },
      {
        ...LATE,
        id: 'reply-external',
        parentId: 'shop-z',
        accountId: null,
        authorPubkey: 'cd'.repeat(32),
        text: 'external child',
      },
      {
        ...LATE,
        id: 'reply-orphan',
        parentId: 'shop-z',
        accountId: null,
        authorPubkey: null,
        text: 'orphan child',
      },
      {
        ...LATE,
        id: 'reply-deleted',
        parentId: 'shop-z',
        text: 'deleted child',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
    ]);
    await store.recordZapper(zapper, 'receipt-shop', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listShopsByAccount('acc', 10);
    expect(listed.map((row) => row.id)).toEqual(['shop-z', 'shop-m', 'shop-late', 'shop-early']);
    expect(listed[0]?.replyCount).toBe(2);
    expect((await store.listShopsByAccount('acc', 1)).map((row) => row.id)).toEqual(['shop-z']);
  });

  it('counts member credits only for the author and ignores non-exact repayable flags', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'credit-own', goalRepayable: true },
      {
        ...LATE,
        id: 'credit-other',
        accountId: 'other',
        goalRepayable: true,
        shopAccount: { id: 'acc', username: 'ada', name: 'Ada' },
      },
      {
        ...TIE_LOW,
        id: 'credit-assigned',
        goalRepayable: true,
        shopAccount: { id: 'assignee', username: 'bob', name: 'Bob' },
      },
      { ...TIE_HIGH, id: 'ask-not-repayable', goalSats: 100 },
      {
        ...TIE_HIGH,
        id: 'ask-string-true',
        goalSats: 50,
        goalRepayable: 'true' as unknown as true,
      },
    ]);
    expect(await store.countCreditsByAccount('acc')).toBe(2);
    expect(await store.countCreditsByAccount('other')).toBe(1);
    expect((await store.listCreditsByAccount('acc', 10)).map((row) => row.id)).toEqual([
      'credit-assigned',
      'credit-own',
    ]);
    expect(await store.listCreditsByAccount('assignee', 10)).toEqual([]);
  });

  it('member credits exclude deleted notes and replies even when repayable', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'credit-live', goalRepayable: true },
      {
        ...LATE,
        id: 'credit-deleted',
        goalRepayable: true,
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
      { ...TIE_HIGH, id: 'credit-reply', parentId: 'credit-live', goalRepayable: true },
    ]);
    expect(await store.countCreditsByAccount('acc')).toBe(1);
    expect((await store.listCreditsByAccount('acc', 10)).map((row) => row.id)).toEqual([
      'credit-live',
    ]);
  });

  it('member credits include unfunded and still-live repaid notes', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'credit-unfunded',
        goalRepayable: true,
        goalSats: 100,
        sats: 0,
        goalFundedAt: null,
      },
      {
        ...LATE,
        id: 'credit-repaid-funded-at',
        goalRepayable: true,
        goalSats: 100,
        sats: 40,
        goalFundedAt: new Date('2026-09-01T00:00:00.000Z'),
      },
      {
        ...TIE_LOW,
        id: 'credit-repaid-sats',
        goalRepayable: true,
        goalSats: 50,
        sats: 50,
      },
    ]);
    expect(await store.countCreditsByAccount('acc')).toBe(3);
    expect((await store.listCreditsByAccount('acc', 10)).map((row) => row.id)).toEqual([
      'credit-repaid-sats',
      'credit-repaid-funded-at',
      'credit-unfunded',
    ]);
  });

  it('lists member credits newest-first with an id tie, limit, and attributed replyCount', async () => {
    const zapper = 'ab'.repeat(32);
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'credit-early', goalRepayable: true },
      { ...LATE, id: 'credit-late', goalRepayable: true },
      { ...TIE_LOW, id: 'credit-m', goalRepayable: true },
      { ...TIE_HIGH, id: 'credit-z', goalRepayable: true },
      { ...LATE, id: 'reply-member', parentId: 'credit-z', text: 'member child' },
      {
        ...LATE,
        id: 'reply-zapper',
        parentId: 'credit-z',
        accountId: null,
        authorPubkey: zapper.toUpperCase(),
        text: 'zapper child',
      },
      {
        ...LATE,
        id: 'reply-external',
        parentId: 'credit-z',
        accountId: null,
        authorPubkey: 'cd'.repeat(32),
        text: 'external child',
      },
      {
        ...LATE,
        id: 'reply-orphan',
        parentId: 'credit-z',
        accountId: null,
        authorPubkey: null,
        text: 'orphan child',
      },
      {
        ...LATE,
        id: 'reply-deleted',
        parentId: 'credit-z',
        text: 'deleted child',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
    ]);
    await store.recordZapper(zapper, 'receipt-credit', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listCreditsByAccount('acc', 10);
    expect(listed.map((row) => row.id)).toEqual([
      'credit-z',
      'credit-m',
      'credit-late',
      'credit-early',
    ]);
    expect(listed[0]?.replyCount).toBe(2);
    expect((await store.listCreditsByAccount('acc', 1)).map((row) => row.id)).toEqual(['credit-z']);
  });

  it('listPostsByPubkey is case-insensitive and excludes account and deleted rows', async () => {
    const pubkey = 'aa'.repeat(32);
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'ext-a',
      accountId: null,
      authorPubkey: pubkey.toUpperCase(),
      text: 'external',
    });
    await store.create({
      ...LATE,
      id: 'ext-acc',
      accountId: 'acc',
      authorPubkey: pubkey,
      text: 'member with same key',
    });
    await store.create({
      ...LATE,
      id: 'ext-dead',
      accountId: null,
      authorPubkey: pubkey,
      text: 'hidden',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.create({
      ...LATE,
      id: 'ext-other',
      accountId: null,
      authorPubkey: 'bb'.repeat(32),
      text: 'other',
    });
    await store.create({
      ...LATE,
      id: 'ext-reply',
      parentId: 'ext-a',
      accountId: null,
      authorPubkey: pubkey,
      text: 'reply',
    });
    expect((await store.listPostsByPubkey(pubkey, 10)).map((row) => row.id)).toEqual(['ext-a']);
    expect((await store.listPostsByPubkey(pubkey.toUpperCase(), 10)).map((row) => row.id)).toEqual([
      'ext-a',
    ]);
    expect((await store.listPostsByPubkey('Aa'.repeat(32), 10)).map((row) => row.id)).toEqual([
      'ext-a',
    ]);
  });

  it('listPostsByPubkey is newest-first and honors limit', async () => {
    const pubkey = 'cc'.repeat(32);
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'p-early',
      accountId: null,
      authorPubkey: pubkey,
    });
    await store.create({
      ...LATE,
      id: 'p-late',
      accountId: null,
      authorPubkey: pubkey,
    });
    await store.create({
      ...TIE_HIGH,
      id: 'p-z',
      accountId: null,
      authorPubkey: pubkey,
    });
    await store.create({
      ...TIE_LOW,
      id: 'p-m',
      accountId: null,
      authorPubkey: pubkey,
    });
    expect((await store.listPostsByPubkey(pubkey, 10)).map((row) => row.id)).toEqual([
      'p-z',
      'p-m',
      'p-late',
      'p-early',
    ]);
    expect((await store.listPostsByPubkey(pubkey, 1)).map((row) => row.id)).toEqual(['p-z']);
  });

  it('listPostsByPubkey includes replyCount of live attributed children only', async () => {
    const pubkey = 'aa'.repeat(32);
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'ext-a',
      accountId: null,
      authorPubkey: pubkey,
      text: 'external',
    });
    await store.create({ ...LATE, id: 'r-member', parentId: 'ext-a', text: 'member child' });
    await store.create({
      ...LATE,
      id: 'r-damus',
      parentId: 'ext-a',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'damus child',
    });
    await store.create({
      ...LATE,
      id: 'r-external',
      parentId: 'ext-a',
      accountId: null,
      authorPubkey: 'bb'.repeat(32),
      name: 'External',
      text: 'external child',
    });
    await store.create({
      ...LATE,
      id: 'r-hidden',
      parentId: 'ext-a',
      text: 'hidden member',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.recordZapper('bb'.repeat(32), 'receipt-bb', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listPostsByPubkey(pubkey, 10);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.replyCount).toBe(2);
  });

  it('counts and lists only unassigned external shops for a case-insensitive pubkey', async () => {
    const pubkey = 'aa'.repeat(32);
    const zapper = 'bb'.repeat(32);
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'external-shop-early',
        accountId: null,
        authorPubkey: pubkey.toUpperCase(),
        text: '#21GiftsShop',
      },
      {
        ...LATE,
        id: 'external-shop-late',
        accountId: null,
        authorPubkey: pubkey,
        text: '#21giftsshop!',
        shopAccount: null,
      },
      {
        ...TIE_LOW,
        id: 'external-shop-m',
        accountId: null,
        authorPubkey: pubkey,
        text: '#21GiftsShop',
      },
      {
        ...TIE_HIGH,
        id: 'external-shop-z',
        accountId: null,
        authorPubkey: pubkey,
        text: '#21GiftsShop',
      },
      { ...LATE, id: 'member-shop', authorPubkey: pubkey, text: '#21GiftsShop' },
      {
        ...LATE,
        id: 'assigned-shop',
        accountId: null,
        authorPubkey: pubkey,
        text: '#21GiftsShop',
        shopAccount: { id: 'acc', username: 'ada', name: 'Ada' },
      },
      {
        ...LATE,
        id: 'null-pubkey-shop',
        accountId: null,
        authorPubkey: null,
        text: '#21GiftsShop',
      },
      {
        ...LATE,
        id: 'deleted-external-shop',
        accountId: null,
        authorPubkey: pubkey,
        text: '#21GiftsShop',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
      {
        ...LATE,
        id: 'external-shop-reply',
        accountId: null,
        authorPubkey: pubkey,
        text: '#21GiftsShop',
        parentId: 'external-shop-early',
      },
      {
        ...LATE,
        id: 'external-shop-prefix',
        accountId: null,
        authorPubkey: pubkey,
        text: '#21GiftsShopper',
      },
      {
        ...LATE,
        id: 'other-pubkey-shop',
        accountId: null,
        authorPubkey: 'dd'.repeat(32),
        text: '#21GiftsShop',
      },
      { ...LATE, id: 'member-child', parentId: 'external-shop-z', text: 'member child' },
      {
        ...LATE,
        id: 'zapper-child',
        parentId: 'external-shop-z',
        accountId: null,
        authorPubkey: zapper.toUpperCase(),
        text: 'zapper child',
      },
      {
        ...LATE,
        id: 'external-child',
        parentId: 'external-shop-z',
        accountId: null,
        authorPubkey: 'cc'.repeat(32),
        text: 'external child',
      },
      {
        ...LATE,
        id: 'deleted-child',
        parentId: 'external-shop-z',
        text: 'deleted child',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
    ]);
    await store.recordZapper(zapper, 'receipt-external-shop', new Date('2026-09-18T10:00:00Z'));
    expect(await store.countShopsByPubkey(pubkey.toUpperCase())).toBe(4);
    const listed = await store.listShopsByPubkey(pubkey.toUpperCase(), 10);
    expect(listed.map((item) => item.id)).toEqual([
      'external-shop-z',
      'external-shop-m',
      'external-shop-late',
      'external-shop-early',
    ]);
    expect(listed[0]?.replyCount).toBe(2);
    expect((await store.listShopsByPubkey(pubkey, 1)).map((item) => item.id)).toEqual([
      'external-shop-z',
    ]);
  });

  it('counts and lists external credits for a case-insensitive pubkey without shop assignment', async () => {
    const pubkey = 'aa'.repeat(32);
    const zapper = 'bb'.repeat(32);
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'external-credit-early',
        accountId: null,
        authorPubkey: pubkey.toUpperCase(),
        goalRepayable: true,
      },
      {
        ...LATE,
        id: 'external-credit-late',
        accountId: null,
        authorPubkey: pubkey,
        goalRepayable: true,
        shopAccount: { id: 'acc', username: 'ada', name: 'Ada' },
      },
      {
        ...TIE_LOW,
        id: 'external-credit-m',
        accountId: null,
        authorPubkey: pubkey,
        goalRepayable: true,
      },
      {
        ...TIE_HIGH,
        id: 'external-credit-z',
        accountId: null,
        authorPubkey: pubkey,
        goalRepayable: true,
      },
      { ...LATE, id: 'member-credit', authorPubkey: pubkey, goalRepayable: true },
      {
        ...LATE,
        id: 'null-pubkey-credit',
        accountId: null,
        authorPubkey: null,
        goalRepayable: true,
      },
      {
        ...LATE,
        id: 'deleted-external-credit',
        accountId: null,
        authorPubkey: pubkey,
        goalRepayable: true,
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
      {
        ...LATE,
        id: 'external-credit-reply',
        accountId: null,
        authorPubkey: pubkey,
        goalRepayable: true,
        parentId: 'external-credit-early',
      },
      {
        ...LATE,
        id: 'external-ask',
        accountId: null,
        authorPubkey: pubkey,
        goalSats: 100,
      },
      {
        ...LATE,
        id: 'other-pubkey-credit',
        accountId: null,
        authorPubkey: 'dd'.repeat(32),
        goalRepayable: true,
      },
      { ...LATE, id: 'member-child', parentId: 'external-credit-z', text: 'member child' },
      {
        ...LATE,
        id: 'zapper-child',
        parentId: 'external-credit-z',
        accountId: null,
        authorPubkey: zapper.toUpperCase(),
        text: 'zapper child',
      },
      {
        ...LATE,
        id: 'external-child',
        parentId: 'external-credit-z',
        accountId: null,
        authorPubkey: 'cc'.repeat(32),
        text: 'external child',
      },
      {
        ...LATE,
        id: 'deleted-child',
        parentId: 'external-credit-z',
        text: 'deleted child',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
    ]);
    await store.recordZapper(zapper, 'receipt-external-credit', new Date('2026-09-18T10:00:00Z'));
    expect(await store.countCreditsByPubkey(pubkey.toUpperCase())).toBe(4);
    const listed = await store.listCreditsByPubkey(pubkey.toUpperCase(), 10);
    expect(listed.map((item) => item.id)).toEqual([
      'external-credit-z',
      'external-credit-m',
      'external-credit-late',
      'external-credit-early',
    ]);
    expect(listed[0]?.replyCount).toBe(2);
    expect((await store.listCreditsByPubkey(pubkey, 1)).map((item) => item.id)).toEqual([
      'external-credit-z',
    ]);
  });

  it('listRepliesByPubkey is empty until the pubkey is a recorded zapper', async () => {
    const pubkey = 'dd'.repeat(32);
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-early',
      parentId: 'a',
      accountId: null,
      authorPubkey: pubkey.toUpperCase(),
      text: 'early',
      createdAt: new Date('2026-08-01T12:00:00.000Z'),
    });
    await store.create({
      ...LATE,
      id: 'r-late',
      parentId: 'a',
      accountId: null,
      authorPubkey: pubkey,
      text: 'late',
      createdAt: new Date('2026-08-01T13:00:00.000Z'),
    });
    const same = new Date('2026-08-01T14:00:00.000Z');
    await store.create({
      ...LATE,
      id: 'rb',
      parentId: 'a',
      accountId: null,
      authorPubkey: pubkey,
      text: 'tie-b',
      createdAt: same,
    });
    await store.create({
      ...LATE,
      id: 'ra',
      parentId: 'a',
      accountId: null,
      authorPubkey: pubkey,
      text: 'tie-a',
      createdAt: same,
    });
    await store.create({
      ...LATE,
      id: 'r-dead',
      parentId: 'a',
      accountId: null,
      authorPubkey: pubkey,
      text: 'hidden',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    expect(await store.listRepliesByPubkey(pubkey, 10)).toEqual([]);
    await store.recordZapper(pubkey, 'receipt-dd', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listRepliesByPubkey(pubkey, 10);
    expect(listed.map((row) => row.id)).toEqual(['rb', 'ra', 'r-late', 'r-early']);
    expect(listed[0]).not.toHaveProperty('replyCount');
    expect((await store.listRepliesByPubkey(pubkey, 1)).map((row) => row.id)).toEqual(['rb']);
    expect(
      (await store.listRepliesByPubkey(pubkey.toUpperCase(), 10)).map((row) => row.id),
    ).toEqual(['rb', 'ra', 'r-late', 'r-early']);
  });

  it('countByPubkey matches live external posts and zapper replies', async () => {
    const pubkey = 'ee'.repeat(32);
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'ext-post',
      accountId: null,
      authorPubkey: pubkey.toUpperCase(),
    });
    await store.create({
      ...LATE,
      id: 'ext-acc',
      accountId: 'acc',
      authorPubkey: pubkey,
    });
    await store.create({
      ...LATE,
      id: 'ext-dead',
      accountId: null,
      authorPubkey: pubkey,
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.create({
      ...LATE,
      id: 'ext-r1',
      parentId: 'ext-post',
      accountId: null,
      authorPubkey: pubkey,
    });
    await store.create({
      ...LATE,
      id: 'ext-r2',
      parentId: 'ext-post',
      accountId: null,
      authorPubkey: pubkey,
    });
    await store.create({
      ...LATE,
      id: 'ext-r3',
      parentId: 'ext-post',
      accountId: null,
      authorPubkey: pubkey,
    });
    await store.create({
      ...LATE,
      id: 'ext-r-dead',
      parentId: 'ext-post',
      accountId: null,
      authorPubkey: pubkey,
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    expect(await store.countByPubkey(pubkey)).toEqual({ postCount: 1, replyCount: 0 });
    await store.recordZapper(pubkey, 'receipt-ee', new Date('2026-09-18T10:00:00Z'));
    expect(await store.countByPubkey('Ee'.repeat(32))).toEqual({ postCount: 1, replyCount: 3 });
    expect((await store.listRepliesByPubkey(pubkey, 1)).map((row) => row.id)).toHaveLength(1);
    expect(await store.countByPubkey(pubkey)).toEqual({ postCount: 1, replyCount: 3 });
  });

  it('listPostsByAccount and listRepliesByAccount copy photo and video flags', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, text: '' }, JPEG);
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await store.create({ ...LATE, id: 'vid', text: 'clip' }, undefined, {
      contentType: 'video/mp4',
      bytes: mp4,
    });
    await store.create({ ...LATE, id: 'r-photo', parentId: 'vid', text: 're' }, JPEG);
    const posts = await store.listPostsByAccount('acc', 10);
    expect(posts.find((row) => row.id === 'a')?.hasPhoto).toBe(true);
    expect(posts.find((row) => row.id === 'vid')?.hasVideo).toBe(true);
    const replies = await store.listRepliesByAccount('acc', 10);
    expect(replies[0]?.hasPhoto).toBe(true);
  });

  it('deleteById removes the row and returns false when missing', async () => {
    const store = new InMemoryMessageStore([EARLY, LATE]);
    expect(await store.deleteById('missing')).toBe(false);
    expect(await store.deleteById('a')).toBe(true);
    expect(await store.getById('a')).toBeUndefined();
    expect((await store.listLatest(10)).map((row) => row.id)).toEqual(['b']);
  });

  it('markDeleted with expectedSats hides only a live target whose sats still match', async () => {
    const at = new Date('2026-10-01T00:00:00.000Z');
    const store = new InMemoryMessageStore([
      { ...EARLY, sats: 5 },
      { ...LATE, id: 'r', parentId: 'a', text: 'reply' },
    ]);
    expect(await store.markDeleted('a', at, 'staff', 4)).toBe(false);
    expect((await store.getById('a'))?.deletedAt).toBeNull();
    expect((await store.getById('r'))?.deletedAt).toBeNull();
    expect(await store.markDeleted('a', at, 'staff', 5)).toBe(true);
    expect((await store.getById('a'))?.deletedAt?.getTime()).toBe(at.getTime());
    expect((await store.getById('r'))?.deletedAt?.getTime()).toBe(at.getTime());
    expect(await store.markDeleted('a', new Date(1), 'other', 5)).toBe(false);
    expect((await store.getById('a'))?.deletedBy).toBe('staff');
  });

  it('deleteById keeps a credit with sats and removes one without sats', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, sats: 5, goalSats: 10, goalRepayable: true },
      { ...LATE, sats: 0, goalSats: 10, goalRepayable: true },
    ]);
    expect(await store.deleteById('a')).toBe(false);
    expect(await store.getById('a')).toBeDefined();
    expect(await store.deleteById('b')).toBe(true);
    expect(await store.getById('b')).toBeUndefined();
  });

  it('markDeleted returns false when missing and tags the row plus direct replies', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'p-hide', text: 'parent' }, JPEG);
    await store.create({ ...LATE, id: 'c-hide', parentId: 'p-hide', text: 'child' });
    await store.create({ ...EARLY, id: 'other', text: 'other-parent' });
    await store.create({ ...LATE, id: 'c2-live', parentId: 'other', text: 'other-child' });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-hide',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      messageId: 'p-hide',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: 'bb'.repeat(32),
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    expect(await store.recordZapReceipt('receipt-hide', 'p-hide', 21, null)).toBe(true);
    const at = new Date('2026-09-01T12:00:00.000Z');
    expect(await store.markDeleted('missing', at, 'staff')).toBe(false);
    expect(await store.markDeleted('p-hide', at, 'staff')).toBe(true);
    const parent = await store.getById('p-hide');
    const child = await store.getById('c-hide');
    expect(parent?.deletedAt?.toISOString()).toBe(at.toISOString());
    expect(parent?.deletedBy).toBe('staff');
    expect(child?.deletedAt?.toISOString()).toBe(at.toISOString());
    expect(child?.deletedBy).toBe('staff');
    expect(await store.getPhoto('p-hide')).toEqual(JPEG);
    expect((await store.listInvoiceAttempts(10)).map((row) => row.id)).toContain('inv-hide');
    expect(await store.recordZapReceipt('receipt-hide', 'p-hide', 1, null)).toBe(false);
    expect((await store.listLatest(10)).map((row) => row.id)).not.toContain('p-hide');
    expect(await store.listReplies('p-hide')).toEqual([]);
  });

  it('listDirectChildren includes hidden, Damus-only, and gift-only in createdAt then id order', async () => {
    const store = new InMemoryMessageStore();
    const at = new Date('2026-09-01T00:00:00.000Z');
    await store.create({ ...EARLY, id: 'parent', text: 'p' });
    await store.create({
      ...LATE,
      id: 'z-gift',
      parentId: 'parent',
      text: '',
      eventId: null,
      nostrPublishState: 'skipped',
    });
    await store.create({
      ...EARLY,
      id: 'a-damus',
      parentId: 'parent',
      accountId: null,
      name: 'npub',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
    });
    await store.create({
      ...LATE,
      id: 'm-live',
      parentId: 'parent',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
    });
    expect(await store.markDeleted('parent', at, 'staff')).toBe(true);
    expect(await store.listDirectChildren('missing')).toEqual([]);
    const listed = await store.listDirectChildren('parent');
    expect(listed.map((row) => row.id)).toEqual(['a-damus', 'm-live', 'z-gift']);
    expect(listed.every((row) => row.deletedAt?.toISOString() === at.toISOString())).toBe(true);
    listed[0]!.text = 'mutated';
    expect((await store.getById('a-damus'))?.text).toBe('first');
  });

  it('markDeleted keeps original stamps on an already-tagged target and stamps live children', async () => {
    const firstAt = new Date('2026-08-01T00:00:00.000Z');
    const secondAt = new Date('2026-09-01T00:00:00.000Z');
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'p-retag',
        deletedAt: firstAt,
        deletedBy: 'first-staff',
      },
      { ...LATE, id: 'c-retag', parentId: 'p-retag', text: 'child' },
    ]);
    expect(await store.markDeleted('p-retag', secondAt, 'second-staff')).toBe(true);
    const parent = await store.getById('p-retag');
    const child = await store.getById('c-retag');
    expect(parent?.deletedAt?.toISOString()).toBe(firstAt.toISOString());
    expect(parent?.deletedBy).toBe('first-staff');
    expect(child?.deletedAt?.toISOString()).toBe(secondAt.toISOString());
    expect(child?.deletedBy).toBe('second-staff');
  });

  it('markUndeleted returns false when missing and clears matching direct children', async () => {
    const at = new Date('2026-09-01T12:00:00.000Z');
    const later = new Date('2026-09-02T00:00:00.000Z');
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'p-unhide', text: 'parent' }, JPEG);
    await store.create({ ...LATE, id: 'c-match', parentId: 'p-unhide', text: 'child' });
    await store.create({ ...LATE, id: 'c-mismatch', parentId: 'p-unhide', text: 'later' });
    await store.create({
      ...LATE,
      id: 'g-unhide',
      parentId: 'c-match',
      text: 'grandchild',
    });
    await store.create({ ...EARLY, id: 'other-unhide', text: 'other-parent' });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-unhide',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      messageId: 'p-unhide',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: 'bb'.repeat(32),
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    expect(await store.recordZapReceipt('receipt-unhide', 'p-unhide', 21, null)).toBe(true);
    expect(await store.markDeleted('c-mismatch', later, 'other-staff')).toBe(true);
    expect(await store.markDeleted('g-unhide', later, 'other-staff')).toBe(true);
    expect(await store.markDeleted('p-unhide', at, 'staff')).toBe(true);
    expect(await store.markUndeleted('missing')).toBe(false);
    expect(await store.markUndeleted('p-unhide')).toBe(true);
    const parent = await store.getById('p-unhide');
    const matched = await store.getById('c-match');
    const mismatched = await store.getById('c-mismatch');
    const grandchild = await store.getById('g-unhide');
    const other = await store.getById('other-unhide');
    expect(parent?.deletedAt).toBeNull();
    expect(parent?.deletedBy).toBeNull();
    expect(matched?.deletedAt).toBeNull();
    expect(matched?.deletedBy).toBeNull();
    expect(mismatched?.deletedAt?.toISOString()).toBe(later.toISOString());
    expect(mismatched?.deletedBy).toBe('other-staff');
    expect(grandchild?.deletedAt?.toISOString()).toBe(later.toISOString());
    expect(grandchild?.deletedBy).toBe('other-staff');
    expect(other?.deletedAt).toBeNull();
    expect(await store.getPhoto('p-unhide')).toEqual(JPEG);
    expect((await store.listInvoiceAttempts(10)).map((row) => row.id)).toContain('inv-unhide');
    expect(await store.recordZapReceipt('receipt-unhide', 'p-unhide', 1, null)).toBe(false);
    expect((await store.listLatest(10)).map((row) => row.id)).toContain('p-unhide');
    expect((await store.listReplies('p-unhide')).map((row) => row.id)).toEqual(['c-match']);
  });

  it('markUndeleted is a no-op for children when the target is already live', async () => {
    const at = new Date('2026-09-01T12:00:00.000Z');
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'p-live', text: 'parent' });
    await store.create({ ...LATE, id: 'c-hidden', parentId: 'p-live', text: 'child' });
    expect(await store.markDeleted('c-hidden', at, 'staff')).toBe(true);
    expect(await store.markUndeleted('p-live')).toBe(true);
    const parent = await store.getById('p-live');
    const child = await store.getById('c-hidden');
    expect(parent?.deletedAt).toBeNull();
    expect(parent?.deletedBy).toBeNull();
    expect(child?.deletedAt?.toISOString()).toBe(at.toISOString());
    expect(child?.deletedBy).toBe('staff');
  });

  it('setPlace returns false when missing', async () => {
    const store = new InMemoryMessageStore();
    expect(await store.setPlace('missing', { lat: 1, lng: 2, label: null, address: null })).toBe(
      false,
    );
  });

  it('setPlace sets and clears without changing other columns', async () => {
    const store = new InMemoryMessageStore();
    const eventId = '11'.repeat(32);
    await store.create({
      ...EARLY,
      id: 'p-place',
      text: 'shop',
      sats: 21,
      eventId,
    });
    expect(
      await store.setPlace('p-place', { lat: 47.3, lng: 8.5, label: 'Stall', address: null }),
    ).toBe(true);
    const set = await store.getById('p-place');
    expect(set?.place).toEqual({ lat: 47.3, lng: 8.5, label: 'Stall', address: null });
    expect(set?.text).toBe('shop');
    expect(set?.sats).toBe(21);
    expect(set?.eventId).toBe(eventId);
    expect(set?.deletedAt).toBeNull();
    expect(await store.setPlace('p-place', null)).toBe(true);
    const cleared = await store.getById('p-place');
    expect(cleared?.place).toBeNull();
    expect(cleared?.text).toBe('shop');
    expect(cleared?.sats).toBe(21);
    expect(cleared?.eventId).toBe(eventId);
    expect(cleared?.deletedAt).toBeNull();
  });

  it('setShopAccount returns false when missing', async () => {
    const store = new InMemoryMessageStore();
    expect(await store.setShopAccount('missing', null)).toBe(false);
  });

  it('setShopAccount sets and clears without changing other columns', async () => {
    const store = new InMemoryMessageStore();
    const eventId = '11'.repeat(32);
    await store.create({
      ...EARLY,
      id: 'p-shop',
      text: 'shop',
      sats: 21,
      eventId,
      place: { lat: 1, lng: 2, label: 'Pin', address: null },
    });
    const snap = { id: 'shop-acc', username: 'ada', name: 'Ada' };
    expect(await store.setShopAccount('p-shop', snap)).toBe(true);
    snap.name = 'changed';
    const set = await store.getById('p-shop');
    expect(set?.shopAccount).toEqual({ id: 'shop-acc', username: 'ada', name: 'Ada' });
    expect(set?.text).toBe('shop');
    expect(set?.sats).toBe(21);
    expect(set?.eventId).toBe(eventId);
    expect(set?.place).toEqual({ lat: 1, lng: 2, label: 'Pin', address: null });
    expect(set?.deletedAt).toBeNull();
    expect(await store.setShopAccount('p-shop', null)).toBe(true);
    const cleared = await store.getById('p-shop');
    expect(cleared?.shopAccount).toBeNull();
    expect(cleared?.text).toBe('shop');
    expect(cleared?.sats).toBe(21);
    expect(cleared?.eventId).toBe(eventId);
    expect(cleared?.place).toEqual({ lat: 1, lng: 2, label: 'Pin', address: null });
  });

  it('appendEdit stores copies and listEdits returns newest first', async () => {
    const store = new InMemoryMessageStore();
    expect(await store.listEdits('missing')).toEqual([]);
    const place = { lat: 1, lng: 2, label: 'Stall', address: null };
    const older = new Date('2026-08-01T00:00:00.000Z');
    const newer = new Date('2026-08-02T00:00:00.000Z');
    await store.appendEdit({
      id: 'b',
      messageId: 'm1',
      actorId: 'acc',
      createdAt: newer,
      field: 'place',
      before: null,
      after: place,
    });
    await store.appendEdit({
      id: 'a',
      messageId: 'm1',
      actorId: 'acc',
      createdAt: newer,
      field: 'text',
      before: 'old',
      after: 'new',
    });
    await store.appendEdit({
      id: 'c',
      messageId: 'm1',
      actorId: 'acc',
      createdAt: older,
      field: 'shop_account',
      before: { id: 's', username: 'ada', name: 'Ada' },
      after: null,
    });
    await store.appendEdit({
      id: 'other',
      messageId: 'm2',
      actorId: 'acc',
      createdAt: newer,
      field: 'text',
      before: 'x',
      after: 'y',
    });
    place.label = 'mutated';
    newer.setTime(0);
    const listed = await store.listEdits('m1');
    expect(listed.map((row) => row.id)).toEqual(['b', 'a', 'c']);
    expect(listed[0]?.after).toEqual({ lat: 1, lng: 2, label: 'Stall', address: null });
    expect(listed[0]?.createdAt.toISOString()).toBe('2026-08-02T00:00:00.000Z');
    expect(listed[2]?.before).toEqual({ id: 's', username: 'ada', name: 'Ada' });
    const first = listed[0];
    if (first === undefined || typeof first.after !== 'object' || first.after === null) {
      throw new Error('expected place');
    }
    (first.after as { label: string }).label = 'listed';
    const again = await store.listEdits('m1');
    expect(again[0]?.after).toEqual({ lat: 1, lng: 2, label: 'Stall', address: null });
    expect(await store.listEdits('m2')).toHaveLength(1);
  });

  it('create keeps a top-level shop account and copyRow copies a snapshot', async () => {
    const seeded = new InMemoryMessageStore([
      EARLY,
      {
        ...EARLY,
        id: 'seed-shop',
        shopAccount: { id: 'a', username: 'ada', name: 'Ada' },
      },
      { ...LATE, id: 'seed-null', shopAccount: null },
    ]);
    const copied = await seeded.getById('seed-shop');
    expect(copied?.shopAccount).toEqual({ id: 'a', username: 'ada', name: 'Ada' });
    if (copied?.shopAccount) {
      copied.shopAccount.name = 'mutated';
    }
    expect((await seeded.getById('seed-shop'))?.shopAccount?.name).toBe('Ada');
    expect((await seeded.getById('seed-null'))?.shopAccount).toBeNull();
    expect((await seeded.getById('a'))?.shopAccount).toBeNull();

    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'created-shop',
      shopAccount: { id: 'a', username: 'ada', name: 'Ada' },
    });
    const createdShop = await store.getById('created-shop');
    expect(createdShop?.shopAccount).toEqual({ id: 'a', username: 'ada', name: 'Ada' });
    if (createdShop?.shopAccount) {
      createdShop.shopAccount.name = 'mutated';
    }
    expect((await store.getById('created-shop'))?.shopAccount?.name).toBe('Ada');
  });

  it('replyCount and worker scans omit soft-deleted rows', async () => {
    const store = new InMemoryMessageStore();
    const eventId = '11'.repeat(32);
    await store.create({
      ...EARLY,
      id: 'p-scan',
      eventId,
      nostrPublishState: 'published',
      hasPhoto: true,
      text: 'live parent',
    });
    await store.create({
      ...LATE,
      id: 'c-scan',
      parentId: 'p-scan',
      text: 'live child',
    });
    await store.create({
      ...LATE,
      id: 'c-dead',
      parentId: 'p-scan',
      text: 'dead child',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.create({
      ...LATE,
      id: 'c-external',
      parentId: 'p-scan',
      accountId: null,
      authorPubkey: 'bb'.repeat(32),
      text: 'live external child',
    });
    await store.create({
      ...LATE,
      id: 'c-orphan',
      parentId: 'p-scan',
      accountId: null,
      authorPubkey: null,
      text: 'unattributed child',
    });
    await store.recordZapper('bb'.repeat(32), 'receipt-bb', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listLatest(10);
    expect(listed.find((row) => row.id === 'p-scan')?.replyCount).toBe(2);
    expect((await store.listReplies('p-scan')).map((row) => row.id)).toEqual([
      'c-external',
      'c-scan',
    ]);
    expect(await store.listPublishedEventIds(10)).toEqual([eventId]);
    await store.markDeleted('p-scan', new Date('2026-09-02T00:00:00.000Z'), 'staff');
    expect(await store.listPublishedEventIds(10)).toEqual([]);
    expect(await store.listPendingSigned(10)).toEqual([]);
    expect(await store.listSignedMissingPhoto(10)).toEqual([]);
    expect(await store.listSignedMissingVideo(10)).toEqual([]);
    expect(await store.listSignedMissingHashtags(10)).toEqual([]);
    expect(await store.claimUnsigned(10, 1_000, 60_000)).toEqual([]);
    expect(await store.claimUnpublished(10, 1_000, 60_000)).toEqual([]);
  });

  it('deleteById cascades replies, invoices, zap receipts, photo, and video', async () => {
    const store = new InMemoryMessageStore();
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await store.create({ ...EARLY, id: 'p-del', text: 'parent' }, JPEG, {
      contentType: 'video/mp4',
      bytes: mp4,
    });
    await store.create({
      ...LATE,
      id: 'c-del',
      parentId: 'p-del',
      text: 'child',
    });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-del',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      messageId: 'p-del',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: 'bb'.repeat(32),
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(invoice);
    expect(await store.recordZapReceipt('receipt-del', 'p-del', 21, null)).toBe(true);
    expect(await store.recordZapReceipt('receipt-del', 'p-del', 21, null)).toBe(false);
    expect(await store.claimZapPayment('AB'.repeat(32), 'receipt-del', new Date(0))).toBe(true);
    await store.create({ ...LATE });
    expect(await store.recordZapReceipt('receipt-keep', LATE.id, 1, null)).toBe(true);
    const editedAt = new Date('2026-08-01T00:00:00.000Z');
    await store.appendEdit({
      id: 'edit-parent',
      messageId: 'p-del',
      actorId: 'author',
      createdAt: editedAt,
      field: 'text',
      before: 'parent',
      after: 'changed',
    });
    await store.appendEdit({
      id: 'edit-child',
      messageId: 'c-del',
      actorId: 'author',
      createdAt: editedAt,
      field: 'text',
      before: 'child',
      after: 'changed',
    });
    await store.appendEdit({
      id: 'edit-keep',
      messageId: LATE.id,
      actorId: 'author',
      createdAt: editedAt,
      field: 'text',
      before: 'second',
      after: 'kept',
    });
    const videoPath = videoFilePath(resolveMediaDir(), 'p-del', 'video/mp4');
    await readFile(videoPath);
    expect(await store.deleteById('p-del')).toBe(true);
    expect(await store.getById('p-del')).toBeUndefined();
    expect(await store.getById('c-del')).toBeUndefined();
    expect(
      (await store.listInvoiceAttempts(10)).filter((row) => row.messageId === 'p-del'),
    ).toEqual([]);
    expect(await store.recordZapReceipt('receipt-del', 'p-del', 7, null)).toBe(true);
    expect(await store.recordZapReceipt('receipt-keep', 'b', 1, null)).toBe(false);
    expect(await store.claimZapPayment('ab'.repeat(32), 'receipt-other', new Date(1))).toBe(false);
    expect(await store.listEdits('p-del')).toEqual([]);
    expect(await store.listEdits('c-del')).toEqual([]);
    expect((await store.listEdits(LATE.id)).map((row) => row.id)).toEqual(['edit-keep']);
    expect(await store.getPhoto('p-del')).toBeNull();
    await expect(readFile(videoPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('copies the seed and listed rows so callers cannot mutate store state', async () => {
    const seed: MessageRow[] = [EARLY, LATE];
    const store = new InMemoryMessageStore(seed);
    seed.pop();
    seed[0] = { ...LATE, text: 'mutated-seed' };
    const listed = await store.listLatest(10);
    expect(listed).toHaveLength(2);
    listed.pop();
    if (listed[0] !== undefined) {
      listed[0].text = 'mutated-listed';
    }
    const again = await store.listLatest(10);
    expect(again).toHaveLength(2);
    expect(again.map((r) => r.text).sort()).toEqual(['first', 'second']);
  });

  it('returns newest createdAt first', async () => {
    const store = new InMemoryMessageStore([EARLY, LATE]);
    const listed = await store.listLatest(10);
    expect(listed.map((r) => r.id)).toEqual(['b', 'a']);
  });

  it('breaks equal createdAt ties by id descending', async () => {
    const store = new InMemoryMessageStore([TIE_LOW, TIE_HIGH]);
    const listed = await store.listLatest(10);
    expect(listed.map((r) => r.id)).toEqual(['z', 'm']);
  });

  it('keeps equal id and createdAt as a sort tie', async () => {
    const dup: MessageRow = {
      ...TIE_HIGH,
      createdAt: new Date(TIE_HIGH.createdAt.getTime()),
    };
    const store = new InMemoryMessageStore([TIE_HIGH, dup]);
    const listed = await store.listLatest(10);
    expect(listed.map((r) => r.id)).toEqual(['z', 'z']);
  });

  it('caps the list at limit', async () => {
    const store = new InMemoryMessageStore([EARLY, LATE, TIE_HIGH]);
    expect((await store.listLatest(1)).map((r) => r.id)).toEqual(['z']);
  });

  it('returns the existing row when create repeats a non-null eventId', async () => {
    const store = new InMemoryMessageStore();
    const eventId = 'ee'.repeat(32);
    const first = await store.create({ ...EARLY, id: 'm1', eventId });
    const second = await store.create({ ...EARLY, id: 'm2', eventId, text: 'other' });
    expect(second.id).toBe(first.id);
    expect(second.text).toBe(first.text);
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('findLiveByAccountContent hits, misses, skips deleted, and scopes parentId', async () => {
    const store = new InMemoryMessageStore();
    const fp = forumContentFingerprint('cap', JPEG.bytes);
    const first = await store.create({ ...EARLY, id: 'm-photo', text: 'cap' }, JPEG);
    expect(await store.findLiveByAccountContent('acc', null, fp)).toMatchObject({ id: first.id });
    expect(await store.findLiveByAccountContent('acc', null, 'ff'.repeat(32))).toBeUndefined();
    expect(await store.findLiveByAccountContent('other', null, fp)).toBeUndefined();
    await store.create(
      {
        ...LATE,
        id: 'm-reply',
        parentId: 'm-photo',
        text: 'cap',
      },
      JPEG,
    );
    const replyFp = forumContentFingerprint('cap', JPEG.bytes);
    expect((await store.findLiveByAccountContent('acc', 'm-photo', replyFp))?.id).toBe('m-reply');
    expect(await store.findLiveByAccountContent('acc', null, replyFp)).toMatchObject({
      id: first.id,
    });
    await store.markDeleted('m-photo', new Date('2026-09-01T00:00:00.000Z'), 'staff');
    expect(await store.findLiveByAccountContent('acc', null, fp)).toBeUndefined();
  });

  it('create collapses the same live media to the first row', async () => {
    const store = new InMemoryMessageStore();
    const first = await store.create({ ...EARLY, id: 'm1', text: 'same' }, JPEG);
    const second = await store.create({ ...EARLY, id: 'm2', text: 'same' }, JPEG);
    expect(second.id).toBe(first.id);
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('create keeps the first row when the same photo is posted with the same place', async () => {
    const store = new InMemoryMessageStore();
    const place = { lat: 47.3, lng: 8.5, label: 'Stall', address: null };
    const first = await store.create({ ...EARLY, id: 'm1', text: 'same', place }, JPEG);
    const second = await store.create(
      { ...EARLY, id: 'm2', text: 'same', place: { ...place } },
      JPEG,
    );
    expect(second.id).toBe(first.id);
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('create collapses a reply even when the incoming row still carries a pin', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'parent', text: 'parent' });
    const first = await store.create(
      { ...EARLY, id: 'r1', parentId: 'parent', text: 'same' },
      JPEG,
    );
    const second = await store.create(
      {
        ...EARLY,
        id: 'r2',
        parentId: 'parent',
        text: 'same',
        place: { lat: 47.3, lng: 8.5, label: 'Stall', address: null },
      },
      JPEG,
    );
    expect(second.id).toBe(first.id);
    expect(second.place ?? null).toBeNull();
    expect(await store.getById('r2')).toBeUndefined();
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('create throws when the same photo is posted with a different place', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'm1', text: 'same' }, JPEG);
    await expect(
      store.create(
        {
          ...EARLY,
          id: 'm2',
          text: 'same',
          place: { lat: 47.3, lng: 8.5, label: 'Stall', address: null },
        },
        JPEG,
      ),
    ).rejects.toThrow('place conflicts with live media');
    expect(await store.listLatest(10)).toHaveLength(1);
  });

  it('create does not write a second video file on media collapse', async () => {
    const store = new InMemoryMessageStore();
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const video = { contentType: 'video/mp4' as const, bytes: mp4 };
    const first = await store.create({ ...EARLY, id: 'v1', text: 'clip' }, undefined, video);
    const path = videoFilePath(resolveMediaDir(), first.id, 'video/mp4');
    await readFile(path);
    const second = await store.create({ ...EARLY, id: 'v2', text: 'clip' }, undefined, video);
    expect(second.id).toBe(first.id);
    expect(await store.listLatest(10)).toHaveLength(1);
    await readFile(path);
    await expect(
      readFile(videoFilePath(resolveMediaDir(), 'v2', 'video/mp4')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a video capture time on the created row', async () => {
    const store = new InMemoryMessageStore();
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const created = await store.create({ ...EARLY, id: 'v-time', text: 'clip' }, undefined, {
      contentType: 'video/mp4',
      bytes: mp4,
      takenAt: '2020-01-01T00:00:00+00:00',
    });
    expect(created.videoTakenAt).toBe('2020-01-01T00:00:00+00:00');
  });

  it('create keeps text-only posts as separate rows', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 't1', text: 'hi' });
    await store.create({ ...EARLY, id: 't2', text: 'hi' });
    expect(await store.listLatest(10)).toHaveLength(2);
  });

  it('create with accountId null and a photo does not collapse', async () => {
    const store = new InMemoryMessageStore();
    const first = await store.create(
      {
        ...EARLY,
        id: 'damus-1',
        accountId: null,
        text: 'pic',
      },
      JPEG,
    );
    const second = await store.create(
      {
        ...EARLY,
        id: 'damus-2',
        accountId: null,
        text: 'pic',
      },
      JPEG,
    );
    expect(second.id).not.toBe(first.id);
    expect(await store.getById('damus-1')).toBeDefined();
    expect(await store.getById('damus-2')).toBeDefined();
  });

  it('create with distinct non-null eventIds does not collapse the same media', async () => {
    const store = new InMemoryMessageStore();
    const first = await store.create(
      {
        ...EARLY,
        id: 'n',
        text: 'same',
        eventId: '11'.repeat(32),
      },
      JPEG,
    );
    const second = await store.create(
      {
        ...EARLY,
        id: 'z',
        text: 'same',
        eventId: '22'.repeat(32),
      },
      JPEG,
    );
    expect(first.id).toBe('n');
    expect(second.id).toBe('z');
    expect(await store.getById('n')).toBeDefined();
    expect(await store.getById('z')).toBeDefined();
    expect(await store.listLatest(10)).toHaveLength(2);
  });

  it('listFeed pages all, unpaid, active, and popular and skips replies and hidden', async () => {
    const unpaidStaff = {
      ...LATE,
      id: 'staff-unpaid',
      accountId: 'staff',
      text: 'staff unpaid',
      createdAt: new Date('2026-08-04T00:00:00.000Z'),
    };
    const unpaidDeveloper = {
      ...LATE,
      id: 'developer-unpaid',
      accountId: 'developer',
      text: 'developer unpaid',
      createdAt: new Date('2026-08-04T00:30:00.000Z'),
    };
    const paid = { ...LATE, id: 'paid', sats: 21, createdAt: new Date('2026-08-05T00:00:00.000Z') };
    const popularLow = {
      ...EARLY,
      id: 'pop-low',
      sats: 5,
      createdAt: new Date('2026-08-06T00:00:00.000Z'),
    };
    const popularHigh = {
      ...EARLY,
      id: 'pop-high',
      sats: 50,
      createdAt: new Date('2026-08-06T01:00:00.000Z'),
    };
    const hidden = {
      ...EARLY,
      id: 'hidden-feed',
      text: 'hidden',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    };
    const store = new InMemoryMessageStore([
      EARLY,
      LATE,
      unpaidStaff,
      unpaidDeveloper,
      paid,
      popularLow,
      popularHigh,
      hidden,
    ]);
    await store.create({
      ...LATE,
      id: 'feed-reply',
      parentId: 'a',
      text: 'child',
    });
    const emptyStaff = new Set<string>();
    const all = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(all.map((row) => row.id)).toEqual([
      'pop-high',
      'pop-low',
      'paid',
      'developer-unpaid',
      'staff-unpaid',
      'b',
      'a',
    ]);
    expect(all.find((row) => row.id === 'a')?.replyCount).toBe(1);
    const unpaid = await store.listFeed({
      limit: 10,
      mode: 'unpaid',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(unpaid.map((row) => row.id)).toEqual(['developer-unpaid', 'staff-unpaid', 'b', 'a']);
    const active = await store.listFeed({
      limit: 10,
      mode: 'active',
      cursor: null,
      staffAccountIds: new Set(['staff', 'developer']),
    });
    expect(active.map((row) => row.id)).toEqual([
      'pop-high',
      'pop-low',
      'paid',
      'developer-unpaid',
      'staff-unpaid',
    ]);
    const ask = await store.create({
      ...EARLY,
      id: 'ask-open',
      accountId: 'basis',
      sats: 0,
      goalSats: 1000,
      text: 'Need a ticket',
    });
    expect(ask.goalSats).toBe(1000);
    const activeWithAsk = await store.listFeed({
      limit: 10,
      mode: 'active',
      cursor: null,
      staffAccountIds: new Set(['staff', 'developer']),
    });
    expect(activeWithAsk.map((row) => row.id)).not.toContain('ask-open');
    const moderatorAsk = await store.create({
      ...EARLY,
      id: 'moderator-ask',
      accountId: 'staff',
      sats: 0,
      goalSats: 1000,
      text: 'Need a ticket from a moderator',
    });
    expect(moderatorAsk.goalSats).toBe(1000);
    const activeWithModeratorAsk = await store.listFeed({
      limit: 10,
      mode: 'active',
      cursor: null,
      staffAccountIds: new Set(['staff', 'developer']),
    });
    expect(activeWithModeratorAsk.map((row) => row.id)).not.toContain('moderator-ask');
    const unpaidWithAsk = await store.listFeed({
      limit: 10,
      mode: 'unpaid',
      cursor: null,
      staffAccountIds: new Set(['staff', 'developer']),
    });
    expect(unpaidWithAsk.map((row) => row.id)).toContain('ask-open');
    const popular = await store.listFeed({
      limit: 10,
      mode: 'popular',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(popular.map((row) => row.id)).toEqual(['pop-high', 'paid', 'pop-low']);
    const firstPage = await store.listFeed({
      limit: 2,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(firstPage.map((row) => row.id)).toEqual(['pop-high', 'pop-low']);
    const last = firstPage[firstPage.length - 1];
    if (last === undefined) {
      throw new Error('expected last');
    }
    const secondPage = await store.listFeed({
      limit: 2,
      mode: 'all',
      cursor: { k: 't', c: last.createdAt, i: last.id },
      staffAccountIds: emptyStaff,
    });
    expect(secondPage.map((row) => row.id)).toEqual(['paid', 'developer-unpaid']);
    const tieTime = new Date('2026-07-01T00:00:00.000Z');
    const tied = new InMemoryMessageStore([
      { ...EARLY, id: 'z-tie', createdAt: tieTime },
      { ...EARLY, id: 'a-tie', createdAt: tieTime },
    ]);
    const tiedPage = await tied.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(tiedPage.map((row) => row.id)).toEqual(['z-tie', 'a-tie']);
    const popularFirst = await store.listFeed({
      limit: 1,
      mode: 'popular',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(popularFirst[0]?.id).toBe('pop-high');
    const popularSecond = await store.listFeed({
      limit: 10,
      mode: 'popular',
      cursor: {
        k: 's',
        s: popularFirst[0]!.sats,
        c: popularFirst[0]!.createdAt,
        i: popularFirst[0]!.id,
      },
      staffAccountIds: emptyStaff,
    });
    expect(popularSecond.map((row) => row.id)).toEqual(['paid', 'pop-low']);
    const mismatched = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: { k: 's', s: 21, c: last.createdAt, i: last.id },
      staffAccountIds: emptyStaff,
    });
    expect(mismatched.length).toBeGreaterThan(0);
    const popularMismatchedKind = await store.listFeed({
      limit: 10,
      mode: 'popular',
      cursor: { k: 't', c: last.createdAt, i: last.id },
      staffAccountIds: emptyStaff,
    });
    expect(popularMismatchedKind.map((row) => row.id)).toEqual(['pop-high', 'paid', 'pop-low']);
  });

  it('listFeed omits provider profile-note ids without spending a page slot', async () => {
    const realPost = { ...EARLY, id: 'real-post', name: 'Ada', text: 'Ada' };
    const profileNote = {
      ...LATE,
      id: 'profile-note',
      name: 'Ada',
      text: 'Ada',
      createdAt: new Date('2026-08-03T00:00:00.000Z'),
    };
    const store = new InMemoryMessageStore([realPost, profileNote]);
    store.useProfileNoteIds(() => new Set(['profile-note']));
    const emptyStaff = new Set<string>();
    const listed = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(listed.map((row) => row.id)).toEqual(['real-post']);
    const afterExcluded = await store.listFeed({
      limit: 1,
      mode: 'all',
      cursor: { k: 't', c: new Date('2026-08-04T00:00:00.000Z'), i: 'zzz' },
      staffAccountIds: emptyStaff,
    });
    expect(afterExcluded.map((row) => row.id)).toEqual(['real-post']);
    const unbound = new InMemoryMessageStore([realPost, profileNote]);
    const both = await unbound.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(both.map((row) => row.id)).toEqual(['profile-note', 'real-post']);
  });

  it('listFeed filters by hashtag token and pages only matches', async () => {
    const untagged = {
      ...LATE,
      id: 'untagged',
      text: 'living room',
      createdAt: new Date('2026-08-10T00:00:00.000Z'),
    };
    const shop = {
      ...EARLY,
      id: 'shop',
      text: 'Come by #21GiftsShop.',
      createdAt: new Date('2026-08-09T00:00:00.000Z'),
    };
    const shopCase = {
      ...EARLY,
      id: 'shop-case',
      text: 'also #21giftsshop here',
      createdAt: new Date('2026-08-08T00:00:00.000Z'),
    };
    const prefix = {
      ...EARLY,
      id: 'prefix',
      text: 'visit #21GiftsShopper',
      createdAt: new Date('2026-08-07T00:00:00.000Z'),
    };
    const paidShop = {
      ...EARLY,
      id: 'paid-shop',
      text: 'paid #21GiftsShop',
      sats: 21,
      createdAt: new Date('2026-08-06T00:00:00.000Z'),
    };
    const store = new InMemoryMessageStore([untagged, shop, shopCase, prefix, paidShop]);
    await store.create({
      ...LATE,
      id: 'shop-reply',
      parentId: 'shop',
      text: 'reply #21GiftsShop',
    });
    const emptyStaff = new Set<string>();
    const tagged = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
      hashtag: '21GiftsShop',
    });
    expect(tagged.map((row) => row.id)).toEqual(['shop', 'shop-case', 'paid-shop']);
    const omitted = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
    });
    expect(omitted.map((row) => row.id)).toEqual([
      'untagged',
      'shop',
      'shop-case',
      'prefix',
      'paid-shop',
    ]);
    const emptyHashtag = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
      hashtag: '',
    });
    expect(emptyHashtag.map((row) => row.id)).toEqual([
      'untagged',
      'shop',
      'shop-case',
      'prefix',
      'paid-shop',
    ]);
    const firstPage = await store.listFeed({
      limit: 1,
      mode: 'all',
      cursor: null,
      staffAccountIds: emptyStaff,
      hashtag: '21GiftsShop',
    });
    expect(firstPage.map((row) => row.id)).toEqual(['shop']);
    const last = firstPage[0];
    if (last === undefined) {
      throw new Error('expected last');
    }
    const secondPage = await store.listFeed({
      limit: 1,
      mode: 'all',
      cursor: { k: 't', c: last.createdAt, i: last.id },
      staffAccountIds: emptyStaff,
      hashtag: '21GiftsShop',
    });
    expect(secondPage.map((row) => row.id)).toEqual(['shop-case']);
    const unpaidTagged = await store.listFeed({
      limit: 10,
      mode: 'unpaid',
      cursor: null,
      staffAccountIds: emptyStaff,
      hashtag: '21GiftsShop',
    });
    expect(unpaidTagged.map((row) => row.id)).toEqual(['shop', 'shop-case']);
  });

  it('listFeed filters by the country of the pin and pages only matches', async () => {
    const manila = {
      ...EARLY,
      id: 'manila',
      text: 'Manila #21GiftsShop',
      createdAt: new Date('2026-08-10T00:00:00.000Z'),
      place: { lat: 14.5995, lng: 120.9842, label: 'Kenya Street', address: null },
    };
    const nairobi = {
      ...EARLY,
      id: 'nairobi',
      text: 'Nairobi #21GiftsShop',
      createdAt: new Date('2026-08-09T00:00:00.000Z'),
      place: { lat: -1.2921, lng: 36.8219, label: null, address: null },
    };
    const cebu = {
      ...EARLY,
      id: 'cebu',
      text: 'Cebu #21GiftsShop',
      createdAt: new Date('2026-08-08T00:00:00.000Z'),
      place: { lat: 10.293, lng: 123.902, label: null, address: null },
    };
    const sea = {
      ...EARLY,
      id: 'sea',
      text: 'Boat #21GiftsShop',
      createdAt: new Date('2026-08-07T00:00:00.000Z'),
      place: { lat: 30, lng: -40, label: null, address: null },
    };
    const unpinned = {
      ...EARLY,
      id: 'unpinned',
      text: 'No pin #21GiftsShop',
      createdAt: new Date('2026-08-06T00:00:00.000Z'),
      place: null,
    };
    const store = new InMemoryMessageStore([manila, nairobi, cebu, sea, unpinned]);
    const emptyStaff = new Set<string>();
    const query = { limit: 10, mode: 'all' as const, cursor: null, staffAccountIds: emptyStaff };
    expect((await store.listFeed({ ...query, country: 'PH' })).map((row) => row.id)).toEqual([
      'manila',
      'cebu',
    ]);
    expect((await store.listFeed({ ...query, country: 'KE' })).map((row) => row.id)).toEqual([
      'nairobi',
    ]);
    expect((await store.listFeed({ ...query, country: 'CH' })).map((row) => row.id)).toEqual([]);
    expect(
      (await store.listFeed({ ...query, country: '', hashtag: '21GiftsShop' })).map(
        (row) => row.id,
      ),
    ).toEqual(['manila', 'nairobi', 'cebu', 'sea', 'unpinned']);
    const firstPage = await store.listFeed({ ...query, limit: 1, country: 'PH' });
    expect(firstPage.map((row) => row.id)).toEqual(['manila']);
    const secondPage = await store.listFeed({
      ...query,
      limit: 1,
      country: 'PH',
      cursor: { k: 't', c: manila.createdAt, i: 'manila' },
    });
    expect(secondPage.map((row) => row.id)).toEqual(['cebu']);
  });

  it('listFeed replyCount includes zapper children like listLatest', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-member',
      parentId: 'a',
      text: 'member child',
    });
    await store.create({
      ...LATE,
      id: 'r-external',
      parentId: 'a',
      accountId: null,
      authorPubkey: 'cc'.repeat(32),
      text: 'external reply',
    });
    await store.create({
      ...LATE,
      id: 'r-orphan',
      parentId: 'a',
      accountId: null,
      authorPubkey: null,
      text: 'unattributed reply',
    });
    await store.recordZapper('cc'.repeat(32), 'receipt-cc', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: new Set(),
    });
    expect(listed.map((row) => row.id)).toEqual(['a']);
    expect(listed[0]?.replyCount).toBe(2);
  });

  it('lists only top-level notes with replyCount and lists replies oldest-first', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r1',
      parentId: 'a',
      text: 'reply-early',
      createdAt: new Date('2026-08-01T12:00:00.000Z'),
    });
    await store.create({
      ...LATE,
      id: 'r2',
      parentId: 'a',
      text: 'reply-late',
      createdAt: new Date('2026-08-01T13:00:00.000Z'),
    });
    await store.create({
      ...LATE,
      id: 'r-external',
      parentId: 'a',
      accountId: null,
      authorPubkey: 'cc'.repeat(32),
      text: 'external reply',
      createdAt: new Date('2026-08-01T12:30:00.000Z'),
    });
    await store.create({
      ...LATE,
      id: 'r-orphan',
      parentId: 'a',
      accountId: null,
      authorPubkey: null,
      text: 'unattributed reply',
      createdAt: new Date('2026-08-01T12:45:00.000Z'),
    });
    await store.recordZapper('cc'.repeat(32), 'receipt-cc', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listLatest(10);
    expect(listed.map((r) => r.id)).toEqual(['a']);
    expect(listed[0]?.replyCount).toBe(3);
    const replies = await store.listReplies('a');
    expect(replies.map((r) => r.id)).toEqual(['r1', 'r-external', 'r2']);
  });

  it('listReplies and replyCount include external children but omit unattributed rows', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-member',
      parentId: 'a',
      text: 'member child',
    });
    await store.create({
      ...LATE,
      id: 'r-damus',
      parentId: 'a',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'damus child',
    });
    await store.create({
      ...LATE,
      id: 'r-external',
      parentId: 'a',
      accountId: null,
      authorPubkey: 'aa'.repeat(32),
      name: 'External',
      text: 'external child',
    });
    await store.create({
      ...LATE,
      id: 'r-hidden',
      parentId: 'a',
      text: 'hidden member',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.recordZapper('aa'.repeat(32), 'receipt-aa', new Date('2026-09-18T10:00:00Z'));
    const listed = await store.listLatest(10);
    expect(listed.find((row) => row.id === 'a')?.replyCount).toBe(2);
    expect((await store.listReplies('a')).map((row) => row.id)).toEqual(['r-external', 'r-member']);
  });

  it('omits legacy external replies until their pubkey is recorded as a zapper', async () => {
    const pubkey = 'ee'.repeat(32);
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-legacy',
      parentId: 'a',
      accountId: null,
      authorPubkey: pubkey,
      text: 'legacy external',
    });
    await store.create({
      ...LATE,
      id: 'r-member',
      parentId: 'a',
      text: 'member child',
    });
    await store.create({
      ...LATE,
      id: 'r-orphan',
      parentId: 'a',
      accountId: null,
      authorPubkey: null,
      text: 'orphan',
    });
    expect((await store.listLatest(10))[0]?.replyCount).toBe(1);
    expect((await store.listPostsByAccount('acc', 10))[0]?.replyCount).toBe(1);
    expect((await store.listReplies('a')).map((row) => row.id)).toEqual(['r-member']);
    expect(await store.isZapperPubkey(pubkey)).toBe(false);
    await store.recordZapper(
      pubkey.toUpperCase(),
      'receipt-legacy',
      new Date('2026-09-18T10:00:00Z'),
    );
    expect(await store.isZapperPubkey(pubkey)).toBe(true);
    expect((await store.listLatest(10))[0]?.replyCount).toBe(2);
    expect((await store.listPostsByAccount('acc', 10))[0]?.replyCount).toBe(2);
    expect((await store.listReplies('a')).map((row) => row.id)).toEqual(['r-legacy', 'r-member']);
  });

  it('listChildIds returns children of any deletedAt and listReplies includeHidden keeps 21gifts hidden children', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'c-live',
      parentId: 'a',
      text: 'live child',
    });
    await store.create({
      ...LATE,
      id: 'c-hidden',
      parentId: 'a',
      text: 'hidden child',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.create({
      ...LATE,
      id: 'c-damus',
      parentId: 'a',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'damus child',
    });
    expect((await store.listChildIds('a')).sort()).toEqual(['c-damus', 'c-hidden', 'c-live']);
    expect(await store.listChildIds('missing')).toEqual([]);
    expect((await store.listReplies('a', 10, true)).map((row) => row.id)).toEqual([
      'c-hidden',
      'c-live',
    ]);
    expect((await store.listReplies('a')).map((row) => row.id)).toEqual(['c-live']);
  });

  it('listDebug includes hidden rows and replies newest-first', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'hidden-top',
      text: 'hidden',
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.create({
      ...LATE,
      id: 'r-debug',
      parentId: 'a',
      text: 'reply',
      createdAt: new Date('2026-08-04T00:00:00.000Z'),
    });
    const debugListed = await store.listDebug(10);
    expect(debugListed.map((row) => row.id)).toEqual(['r-debug', 'hidden-top', 'a']);
    expect(debugListed.find((row) => row.id === 'hidden-top')?.deletedAt?.toISOString()).toBe(
      '2026-09-01T00:00:00.000Z',
    );
    expect(debugListed.find((row) => row.id === 'r-debug')?.parentId).toBe('a');
    expect((await store.listLatest(10)).map((row) => row.id)).toEqual(['a']);
    expect((await store.listDebug(1)).map((row) => row.id)).toEqual(['r-debug']);
  });

  it('listDebug copies photo and video flags without exposing bytes', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, text: '' }, JPEG);
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await store.create({ ...LATE, id: 'vid', text: 'clip' }, undefined, {
      contentType: 'video/mp4',
      bytes: mp4,
    });
    const listed = await store.listDebug(10);
    const photoRow = listed.find((row) => row.id === 'a');
    const videoRow = listed.find((row) => row.id === 'vid');
    expect(photoRow?.hasPhoto).toBe(true);
    expect(videoRow?.hasVideo).toBe(true);
    expect(videoRow?.videoContentType).toBe('video/mp4');
    expect(photoRow).not.toHaveProperty('bytes');
    expect(photoRow).not.toHaveProperty('photo');
  });

  it('listDebug breaks equal createdAt ties by id descending', async () => {
    const same = new Date('2026-08-01T12:00:00.000Z');
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'za', createdAt: same },
      { ...EARLY, id: 'zb', createdAt: same },
    ]);
    expect((await store.listDebug(10)).map((row) => row.id)).toEqual(['zb', 'za']);
  });

  it('listHidden returns [] when empty', async () => {
    expect(await new InMemoryMessageStore().listHidden(10)).toEqual([]);
  });

  it('listHidden returns only rows with deletedAt set', async () => {
    const hiddenAt = new Date('2026-09-01T00:00:00.000Z');
    const store = new InMemoryMessageStore([
      EARLY,
      {
        ...LATE,
        id: 'hidden-top',
        text: 'hidden',
        deletedAt: hiddenAt,
        deletedBy: 'staff',
      },
      {
        ...LATE,
        id: 'r-hidden',
        parentId: 'a',
        text: 'hidden reply',
        deletedAt: hiddenAt,
        deletedBy: 'staff',
      },
    ]);
    const listed = await store.listHidden(10);
    expect(listed.map((row) => row.id)).toEqual(['r-hidden', 'hidden-top']);
    expect(listed.every((row) => row.deletedAt !== null)).toBe(true);
    expect((await store.listLatest(10)).map((row) => row.id)).toEqual(['a']);
  });

  it('listHidden sorts deletedAt descending then id descending and caps at limit', async () => {
    const earlier = new Date('2026-09-01T00:00:00.000Z');
    const later = new Date('2026-09-02T00:00:00.000Z');
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'old', deletedAt: earlier, deletedBy: 'staff' },
      { ...EARLY, id: 'za', deletedAt: later, deletedBy: 'staff' },
      { ...EARLY, id: 'zb', deletedAt: later, deletedBy: 'staff' },
    ]);
    expect((await store.listHidden(10)).map((row) => row.id)).toEqual(['zb', 'za', 'old']);
    expect((await store.listHidden(1)).map((row) => row.id)).toEqual(['zb']);
  });

  it('listHidden copies photo and video flags without exposing bytes', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, text: '' }, JPEG);
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await store.create({ ...LATE, id: 'vid', text: 'clip' }, undefined, {
      contentType: 'video/mp4',
      bytes: mp4,
    });
    await store.markDeleted('a', new Date('2026-09-01T00:00:00.000Z'), 'staff');
    await store.markDeleted('vid', new Date('2026-09-01T00:00:00.000Z'), 'staff');
    const listed = await store.listHidden(10);
    const photoRow = listed.find((row) => row.id === 'a');
    const videoRow = listed.find((row) => row.id === 'vid');
    expect(photoRow?.hasPhoto).toBe(true);
    expect(videoRow?.hasVideo).toBe(true);
    expect(videoRow?.videoContentType).toBe('video/mp4');
    expect(photoRow).not.toHaveProperty('bytes');
    expect(photoRow).not.toHaveProperty('photo');
  });

  it('listIdsByPrefix returns [] when empty', async () => {
    expect(await new InMemoryMessageStore().listIdsByPrefix('d70c4763')).toEqual([]);
  });

  it('listIdsByPrefix matches a mixed-case stored id against a lowercase prefix', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'D70C4763-3033-43da-817a-2c7de9938f27' },
    ]);
    expect(await store.listIdsByPrefix('d70c4763')).toEqual([
      'D70C4763-3033-43da-817a-2c7de9938f27',
    ]);
  });

  it('listIdsByPrefix matches a lowercase stored id against an uppercase prefix', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'd70c4763-3033-43da-817a-2c7de9938f27' },
    ]);
    expect(await store.listIdsByPrefix('D70C4763')).toEqual([
      'd70c4763-3033-43da-817a-2c7de9938f27',
    ]);
  });

  it('listIdsByPrefix matches a non-UUID id', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, id: 'd70c4763not-a-uuid' }]);
    expect(await store.listIdsByPrefix('d70c4763')).toEqual(['d70c4763not-a-uuid']);
  });

  it('listIdsByPrefix includes a soft-hidden row', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'd70c4763-3033-43da-817a-2c7de9938f27',
        deletedAt: new Date('2026-09-01T00:00:00.000Z'),
        deletedBy: 'staff',
      },
    ]);
    expect(await store.listIdsByPrefix('d70c4763')).toEqual([
      'd70c4763-3033-43da-817a-2c7de9938f27',
    ]);
  });

  it('listIdsByPrefix does not match a different prefix', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'd70c4763-3033-43da-817a-2c7de9938f27' },
    ]);
    expect(await store.listIdsByPrefix('ffffffff')).toEqual([]);
  });

  it('listIdsByPrefix stops at two matches', async () => {
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'd70c4763-1' },
      { ...EARLY, id: 'd70c4763-2' },
      { ...EARLY, id: 'd70c4763-3' },
    ]);
    const ids = await store.listIdsByPrefix('d70c4763');
    const allowed = ['d70c4763-1', 'd70c4763-2', 'd70c4763-3'];
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => allowed.includes(id))).toBe(true);
  });

  it('listPlaces excludes replies, hidden notes, and rows with no place', async () => {
    const hiddenAt = new Date('2026-09-01T00:00:00.000Z');
    const same = new Date('2026-08-03T00:00:00.000Z');
    const store = new InMemoryMessageStore([
      { ...EARLY, place: { lat: 1, lng: 2, label: null, address: null } },
      { ...LATE, id: 'plain' },
      {
        ...LATE,
        id: 'reply',
        parentId: 'a',
        place: { lat: 3, lng: 4, label: 'reply', address: null },
      },
      {
        ...LATE,
        id: 'hidden',
        deletedAt: hiddenAt,
        deletedBy: 'staff',
        place: { lat: 5, lng: 6, label: 'hid', address: null },
      },
      { ...LATE, id: 'za', createdAt: same, place: { lat: 7, lng: 8, label: 'A', address: null } },
      {
        ...LATE,
        id: 'zb',
        text: 'Cafe\n\n#21GiftsShop',
        createdAt: same,
        place: { lat: 9, lng: 10, label: 'B', address: null },
      },
    ]);
    const listed = await store.listPlaces(10);
    expect(listed.map((row) => row.id)).toEqual(['zb', 'za', 'a']);
    expect(listed[0]).toEqual({
      id: 'zb',
      name: 'Ada',
      createdAt: same,
      lat: 9,
      lng: 10,
      label: 'B',
      address: null,
      accountId: 'acc',
      shop: true,
      shopNpub: null,
    });
    expect(listed[1]?.shop).toBe(false);
    expect((await store.listPlaces(1)).map((row) => row.id)).toEqual(['zb']);
  });

  it('listPlaces returns a copy of a structured address', async () => {
    const address = {
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    };
    const store = new InMemoryMessageStore([
      { ...EARLY, place: { lat: 47.3, lng: 8.5, label: 'Stall', address } },
    ]);
    const listed = await store.listPlaces(10);
    const listedAddress = listed[0]?.address;
    expect(listedAddress).toEqual(address);
    if (listedAddress !== null && listedAddress !== undefined) {
      listedAddress.street = 'mutated';
    }
    expect((await store.listPlaces(10))[0]?.address).toEqual(address);
    expect((await store.getById('a'))?.place?.address).toEqual(address);
  });

  it('listShopPins keeps live top-level tagged pins with a till and an identity, newest first', async () => {
    const hiddenAt = new Date('2026-09-01T00:00:00.000Z');
    const same = new Date('2026-08-03T00:00:00.000Z');
    const till = { id: 'shop-acc', username: 'ada', name: 'Ada' };
    const address = {
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    };
    const text = 'Fresh coffee and cake every morning.\n\n#21GiftsShop';
    const pin = { lat: 47.37, lng: 8.54, label: 'Stall', address };
    const shop = { ...LATE, text, place: pin, shopAccount: till, shopNpub: 'npub1x' };
    const store = new InMemoryMessageStore([
      { ...shop, id: 'listed-a', createdAt: same },
      { ...shop, id: 'listed-b', createdAt: same },
      { ...shop, id: 'incomplete', text: 'Cafe\n\n#21GiftsShop' },
      { ...shop, id: 'untagged', text: 'Fresh coffee and cake every morning.' },
      { ...shop, id: 'no-till', shopAccount: null },
      { ...LATE, id: 'no-till-field', text, place: pin, shopNpub: 'npub1x' },
      { ...shop, id: 'no-identity', shopNpub: null },
      { ...LATE, id: 'no-npub-field', text, place: pin, shopAccount: till },
      { ...shop, id: 'no-place', place: null },
      { ...LATE, id: 'no-place-field', text, shopAccount: till, shopNpub: 'npub1x' },
      { ...shop, id: 'reply', parentId: 'listed-a' },
      { ...shop, id: 'hidden', deletedAt: hiddenAt, deletedBy: 'staff' },
    ]);
    await store.updatePhoto('listed-b', { contentType: 'image/png', bytes: new Uint8Array([1]) });
    const listed = await store.listShopPins(10);
    expect(listed.map((row) => row.id)).toEqual(['listed-b', 'listed-a', 'incomplete']);
    expect(listed[2]?.shopNpub).toBeNull();
    expect(listed[0]).toEqual({
      id: 'listed-b',
      text,
      place: pin,
      shopNpub: 'npub1x',
      photoContentType: 'image/png',
    });
    expect(listed[1]?.photoContentType).toBeNull();
    const copy = listed[1]?.place.address;
    if (copy !== null && copy !== undefined) copy.street = 'mutated';
    expect((await store.listShopPins(1)).map((row) => row.id)).toEqual(['listed-b']);
    expect((await store.listShopPins(10))[1]?.place.address).toEqual(address);
  });

  it('listShopPins keeps a pin without an address and drops an unknown photo type', async () => {
    const store = new InMemoryMessageStore([
      {
        ...LATE,
        id: 'bare',
        text: 'Fresh coffee and cake every morning.\n\n#21GiftsShop',
        place: { lat: 1, lng: 2, label: 'Stall', address: null },
        shopAccount: { id: 'shop-acc', username: 'ada', name: 'Ada' },
        shopNpub: 'npub1x',
      },
    ]);
    await store.updatePhoto('bare', {
      contentType: 'image/gif' as 'image/png',
      bytes: new Uint8Array([1]),
    });
    expect(await store.listShopPins(10)).toEqual([
      {
        id: 'bare',
        text: 'Fresh coffee and cake every morning.\n\n#21GiftsShop',
        place: { lat: 1, lng: 2, label: 'Stall', address: null },
        shopNpub: null,
        photoContentType: null,
      },
    ]);
  });

  it('listLiveAssignedShops returns live top-level assigned notes and skips the rest', async () => {
    const hiddenAt = new Date('2026-09-01T00:00:00.000Z');
    const shop = { id: 'shop-acc', username: 'ada', name: 'Ada' };
    const store = new InMemoryMessageStore([
      { ...EARLY, id: 'plain' },
      { ...EARLY, id: 'assigned', accountId: 'author', text: 'no tag', shopAccount: shop },
      {
        ...EARLY,
        id: 'reply',
        parentId: 'assigned',
        shopAccount: shop,
      },
      {
        ...EARLY,
        id: 'hidden',
        deletedAt: hiddenAt,
        deletedBy: 'staff',
        shopAccount: shop,
      },
    ]);
    expect(await store.listLiveAssignedShops()).toEqual([
      { id: 'assigned', accountId: 'shop-acc', text: 'no tag' },
    ]);
  });

  it('create nulls place on a reply even when the input row carried a pin', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    const created = await store.create({
      ...LATE,
      id: 'child',
      parentId: 'a',
      text: 'reply',
      place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null },
    });
    expect(created.place).toBeNull();
    expect(await store.listPlaces(10)).toEqual([]);
  });

  it('breaks reply ties by id when createdAt matches', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    const same = new Date('2026-08-01T12:00:00.000Z');
    await store.create({ ...LATE, id: 'rb', parentId: 'a', text: 'b', createdAt: same });
    await store.create({ ...LATE, id: 'ra', parentId: 'a', text: 'a', createdAt: same });
    await store.create({
      ...LATE,
      id: 'rc',
      parentId: 'a',
      accountId: null,
      authorPubkey: 'dd'.repeat(32),
      text: 'external',
      createdAt: same,
    });
    await store.create({
      ...LATE,
      id: 'rd',
      parentId: 'a',
      accountId: null,
      authorPubkey: null,
      text: 'unattributed',
      createdAt: same,
    });
    await store.recordZapper('dd'.repeat(32), 'receipt-dd', new Date('2026-09-18T10:00:00Z'));
    expect((await store.listReplies('a')).map((r) => r.id)).toEqual(['ra', 'rb', 'rc']);
  });

  it('listRecentReplies is newest createdAt first and breaks ties by id descending', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-early',
      parentId: 'a',
      text: 'early',
      createdAt: new Date('2026-08-01T12:00:00.000Z'),
      eventId: '11'.repeat(32),
    });
    await store.create({
      ...LATE,
      id: 'r-late',
      parentId: 'a',
      text: 'late',
      createdAt: new Date('2026-08-01T13:00:00.000Z'),
      eventId: '22'.repeat(32),
    });
    const same = new Date('2026-08-01T14:00:00.000Z');
    await store.create({
      ...LATE,
      id: 'rb',
      parentId: 'a',
      text: 'tie-b',
      createdAt: same,
      eventId: '33'.repeat(32),
    });
    await store.create({
      ...LATE,
      id: 'ra',
      parentId: 'a',
      text: 'tie-a',
      createdAt: same,
      eventId: '44'.repeat(32),
    });
    expect((await store.listRecentReplies(10)).map((row) => row.id)).toEqual([
      'rb',
      'ra',
      'r-late',
      'r-early',
    ]);
  });

  it('listRecentReplies honors limit', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-early',
      parentId: 'a',
      text: 'early',
      createdAt: new Date('2026-08-01T12:00:00.000Z'),
      eventId: '11'.repeat(32),
    });
    await store.create({
      ...LATE,
      id: 'r-late',
      parentId: 'a',
      text: 'late',
      createdAt: new Date('2026-08-01T13:00:00.000Z'),
      eventId: '22'.repeat(32),
    });
    expect((await store.listRecentReplies(1)).map((row) => row.id)).toEqual(['r-late']);
  });

  it('listRecentReplies excludes top-level, hidden, null eventId, and empty eventId', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      eventId: 'aa'.repeat(32),
    });
    await store.create({
      ...LATE,
      id: 'r-live',
      parentId: 'a',
      text: 'live',
      eventId: '11'.repeat(32),
    });
    await store.create({
      ...LATE,
      id: 'r-hidden',
      parentId: 'a',
      text: 'hidden',
      eventId: '22'.repeat(32),
      deletedAt: new Date('2026-09-01T00:00:00.000Z'),
      deletedBy: 'staff',
    });
    await store.create({
      ...LATE,
      id: 'r-null',
      parentId: 'a',
      text: 'null event',
      eventId: null,
    });
    await store.create({
      ...LATE,
      id: 'r-empty',
      parentId: 'a',
      text: 'empty event',
      eventId: '',
    });
    expect((await store.listRecentReplies(10)).map((row) => row.id)).toEqual(['r-live']);
  });

  it('listRecentReplies includes a live unattributed reply with an event id', async () => {
    const store = new InMemoryMessageStore([EARLY]);
    await store.create({
      ...LATE,
      id: 'r-orphan',
      parentId: 'a',
      accountId: null,
      authorPubkey: 'ee'.repeat(32),
      text: 'orphan',
      eventId: '11'.repeat(32),
    });
    expect(await store.isZapperPubkey('ee'.repeat(32))).toBe(false);
    expect((await store.listRecentReplies(10)).map((row) => row.id)).toEqual(['r-orphan']);
    expect((await store.listReplies('a')).map((row) => row.id)).toEqual([]);
  });

  it('listRecentReplies returns copies without photo bytes', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.create(
      {
        ...LATE,
        id: 'r-copy',
        parentId: 'a',
        text: 'reply',
        eventId: '11'.repeat(32),
      },
      JPEG,
    );
    const listed = await store.listRecentReplies(10);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.hasPhoto).toBe(true);
    expect(listed[0]).not.toHaveProperty('bytes');
    expect(listed[0]).not.toHaveProperty('photo');
    if (listed[0] !== undefined) {
      listed[0].text = 'mutated';
    }
    expect((await store.listRecentReplies(10))[0]?.text).toBe('reply');
  });

  it('listPublishedEventIds returns top-level non-null event ids newest-first', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'p1',
      eventId: '11'.repeat(32),
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    await store.create({
      ...EARLY,
      id: 'p2',
      eventId: '22'.repeat(32),
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
    });
    await store.create({
      ...EARLY,
      id: 'reply',
      parentId: 'p1',
      eventId: '33'.repeat(32),
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
    });
    expect(await store.listPublishedEventIds(10)).toEqual(['22'.repeat(32), '11'.repeat(32)]);
  });

  it('claimUnsigned skips Damus-only rows and replies whose parent has no eventId', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'damus', accountId: null });
    expect(await store.claimUnsigned(10, 1_000, 60_000)).toEqual([]);
    await store.create({ ...EARLY, id: 'parent' });
    await store.create({ ...LATE, id: 'child', parentId: 'parent' });
    const first = await store.claimUnsigned(10, 1_000, 60_000);
    expect(first.map((row) => row.id)).toEqual(['parent']);
    expect(await store.claimUnsigned(10, 1_000, 60_000)).toEqual([]);
    await store.updateSignedEvent('parent', 'ee'.repeat(32), { id: 'ee'.repeat(32) });
    const claimed = await store.claimUnsigned(10, 2_000_000, 60_000);
    expect(claimed.map((row) => row.id)).toEqual(['child']);
  });

  it('create then list returns the new row', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.create(EARLY);
    expect(created.text).toBe('first');
    expect(created.hasPhoto).toBe(false);
    expect(created.receivedSats).toBe(0);
    expect(created.goalSats).toBeNull();
    expect(created.goalRepayable).toBeNull();
    expect(created.goalTermDays).toBeNull();
    expect(created).not.toBe(EARLY);
    expect((await store.listLatest(10))[0]?.id).toBe('a');
  });

  it('create stores receivedSats 0 when the incoming property is undefined', async () => {
    const store = new InMemoryMessageStore();
    const row: MessageRow = {
      id: 'undef-received',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    (row as { receivedSats: number | undefined }).receivedSats = undefined;
    await store.create(row);
    expect((await store.getById('undef-received'))?.receivedSats).toBe(0);
  });

  it('create round-trips a top-level goalSats and defaults null without one', async () => {
    const store = new InMemoryMessageStore();
    const withGoal = await store.create({ ...EARLY, id: 'goal', goalSats: 21000 });
    expect(withGoal.goalSats).toBe(21000);
    expect(withGoal.goalRepayable).toBeNull();
    expect(withGoal.goalTermDays).toBeNull();
    expect((await store.getById('goal'))?.goalSats).toBe(21000);
    const without = await store.create({ ...LATE, id: 'nogoal' });
    expect(without.goalSats).toBeNull();
    expect(without.goalRepayable).toBeNull();
    expect(without.goalTermDays).toBeNull();
    expect((await store.getById('nogoal'))?.goalSats).toBeNull();
  });

  it('create round-trips a top-level goalRepayable and stores null without one', async () => {
    const store = new InMemoryMessageStore();
    const withFlag = await store.create({
      ...EARLY,
      id: 'repay',
      goalSats: 21000,
      goalRepayable: true,
    });
    expect(withFlag.goalRepayable).toBe(true);
    expect(withFlag.goalTermDays).toBeNull();
    expect((await store.getById('repay'))?.goalRepayable).toBe(true);
    const without = await store.create({ ...LATE, id: 'nogoal', goalSats: 21000 });
    expect(without.goalRepayable).toBeNull();
    expect((await store.getById('nogoal'))?.goalRepayable).toBeNull();
  });

  it('create round-trips a top-level goalTermDays and stores null without one', async () => {
    const store = new InMemoryMessageStore();
    const withTerm = await store.create({
      ...EARLY,
      id: 'term',
      goalSats: 21000,
      goalRepayable: true,
      goalTermDays: 30,
    });
    expect(withTerm.goalTermDays).toBe(30);
    expect((await store.getById('term'))?.goalTermDays).toBe(30);
    await store.addSats('term', 10, null);
    expect((await store.getById('term'))?.goalFundedAt).toBeNull();
    await store.addSats('term', 20_990, null);
    const fundedAt = (await store.getById('term'))?.goalFundedAt;
    expect(fundedAt).toBeInstanceOf(Date);
    await store.addSats('term', 1, null);
    expect((await store.getById('term'))?.goalFundedAt?.getTime()).toBe(fundedAt?.getTime());
    const unpaid = await store.create({
      ...LATE,
      id: 'unpriced',
      goalRepayable: true,
      goalSats: null,
    });
    await store.addSats(unpaid.id, 21, null);
    expect((await store.getById(unpaid.id))?.goalFundedAt).toBeNull();
    const zero = await store.create({
      ...LATE,
      id: 'zerogoal',
      goalRepayable: true,
      goalSats: 0,
    });
    await store.addSats(zero.id, 21, null);
    expect((await store.getById(zero.id))?.goalFundedAt).toBeNull();
    const without = await store.create({ ...LATE, id: 'nogoal', goalSats: 21000 });
    expect(without.goalTermDays).toBeNull();
    expect((await store.getById('nogoal'))?.goalTermDays).toBeNull();
  });

  it('funds a fiat ask when its collected ask currency reaches the typed amount', async () => {
    const store = new InMemoryMessageStore();
    const usd = (amount: string | null): FiatAmounts => ({
      usd: amount,
      chf: null,
      eur: null,
      php: null,
    });
    // Far below goalSats, but the USD total reaches the typed 1.005 (1.01 in cents).
    await store.create({
      ...EARLY,
      id: 'fiat-funded',
      goalSats: 1_000_000,
      goalCurrency: 'USD',
      goalAmount: '1.005',
      goalRepayable: true,
      goalTermDays: 1,
    });
    await store.addSats('fiat-funded', 10, usd('1.00'));
    expect((await store.getById('fiat-funded'))?.goalFundedAt).toBeNull();
    await store.recordZapReceipt('fiat-funded-gift', 'fiat-funded', 1, usd('0.01'));
    const fundedAt = (await store.getById('fiat-funded'))?.goalFundedAt;
    expect(fundedAt).toBeInstanceOf(Date);
    await store.addSats('fiat-funded', 5, usd('9.00'));
    expect((await store.getById('fiat-funded'))?.goalFundedAt?.getTime()).toBe(fundedAt?.getTime());

    // Past goalSats, but no USD snapshot and only 0.50 USD: still collecting.
    await store.create({
      ...LATE,
      id: 'fiat-sats-only',
      goalSats: 100,
      goalCurrency: 'USD',
      goalAmount: '1.00',
      goalRepayable: true,
      goalTermDays: 1,
    });
    await store.addSats('fiat-sats-only', 500, null);
    await store.addSats('fiat-sats-only', 500, usd('0.50'));
    expect((await store.getById('fiat-sats-only'))?.goalFundedAt).toBeNull();
    // A delta on a zero-sat credit adds nothing.
    await store.addSats('fiat-sats-only', 0, usd('0.50'));
    expect((await store.getById('fiat-sats-only'))?.goalFundedAt).toBeNull();

    // A typed amount that rounds to 0 cents is never reached. POST /messages
    // refuses such a repayable fiat ask, so only a row written directly can
    // hold one; the store still must not treat it as funded.
    await store.create({
      ...LATE,
      id: 'fiat-dust',
      goalSats: 1,
      goalCurrency: 'USD',
      goalAmount: '0.001',
      goalRepayable: true,
      goalTermDays: 1,
    });
    await store.addSats('fiat-dust', 5, usd('0.01'));
    expect((await store.getById('fiat-dust'))?.goalFundedAt).toBeNull();

    // A fiat ask without a typed amount keeps the sat rule.
    await store.create({
      ...LATE,
      id: 'fiat-untyped',
      goalSats: 100,
      goalCurrency: 'CHF',
      goalAmount: null,
      goalRepayable: true,
      goalTermDays: 1,
    });
    await store.addSats('fiat-untyped', 100, null);
    expect((await store.getById('fiat-untyped'))?.goalFundedAt).toBeInstanceOf(Date);

    // An empty or unparsable typed amount is no typed amount (SQL can only
    // hold NULL there): the sat rule decides, and a fiat snapshot alone does not.
    for (const goalAmount of ['', 'abc']) {
      const id = `fiat-unparsable-${goalAmount === '' ? 'empty' : goalAmount}`;
      await store.create({
        ...LATE,
        id,
        goalSats: 100,
        goalCurrency: 'EUR',
        goalAmount,
        goalRepayable: true,
        goalTermDays: 1,
      });
      await store.addSats(id, 99, { usd: null, chf: null, eur: '999.00', php: null });
      expect((await store.getById(id))?.goalFundedAt).toBeNull();
      await store.addSats(id, 1, null);
      expect((await store.getById(id))?.goalFundedAt).toBeInstanceOf(Date);
    }

    // A collected total that does not parse reaches nothing.
    await store.create(
      {
        ...LATE,
        id: 'fiat-bad-total',
        goalSats: 1,
        goalCurrency: 'USD',
        goalAmount: '1.00',
        goalRepayable: true,
        goalTermDays: 1,
      },
      undefined,
      undefined,
      undefined,
      usd('n/a'),
    );
    await store.addSats('fiat-bad-total', 5, null);
    expect((await store.getById('fiat-bad-total'))?.goalFundedAt).toBeNull();

    // A BTC ask keeps the sat rule.
    await store.create({
      ...LATE,
      id: 'btc-ask',
      goalSats: 100,
      goalCurrency: 'BTC',
      goalAmount: '100',
      goalRepayable: true,
      goalTermDays: 1,
    });
    await store.addSats('btc-ask', 99, null);
    expect((await store.getById('btc-ask'))?.goalFundedAt).toBeNull();
    await store.addSats('btc-ask', 1, null);
    expect((await store.getById('btc-ask'))?.goalFundedAt).toBeInstanceOf(Date);
  });

  it('create stores null goalSats on a reply even when the row asked for one', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    const child = await store.create({
      ...LATE,
      id: 'child-goal',
      parentId: 'a',
      text: 'reply',
      goalSats: 21000,
    });
    expect(child.goalSats).toBeNull();
    expect((await store.getById('child-goal'))?.goalSats).toBeNull();
  });

  it('create stores null goalRepayable on a reply even when the row asked for one', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    const child = await store.create({
      ...LATE,
      id: 'child-repay',
      parentId: 'a',
      text: 'reply',
      goalSats: 21000,
      goalRepayable: true,
    });
    expect(child.goalRepayable).toBeNull();
    expect((await store.getById('child-repay'))?.goalRepayable).toBeNull();
  });

  it('create stores null goalTermDays on a reply even when the row asked for one', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    const child = await store.create({
      ...LATE,
      id: 'child-term',
      parentId: 'a',
      text: 'reply',
      goalSats: 21000,
      goalRepayable: true,
      goalTermDays: 30,
    });
    expect(child.goalTermDays).toBeNull();
    expect((await store.getById('child-term'))?.goalTermDays).toBeNull();
  });

  it('create with non-null parentId when the parent is missing throws and does not append', async () => {
    const store = new InMemoryMessageStore();
    await expect(
      store.create({ ...LATE, id: 'orphan', parentId: 'missing', text: 'reply' }),
    ).rejects.toThrow('parent missing or deleted');
    expect(await store.getById('orphan')).toBeUndefined();
    expect(await store.listDebug(10)).toEqual([]);
  });

  it('create with non-null parentId when the parent has deletedAt set throws and does not append a live child', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'p-dead', text: 'parent' });
    await store.markDeleted('p-dead', new Date('2026-09-01T00:00:00.000Z'), 'staff');
    await expect(
      store.create({ ...LATE, id: 'c-dead', parentId: 'p-dead', text: 'reply' }),
    ).rejects.toThrow('parent missing or deleted');
    expect(await store.getById('c-dead')).toBeUndefined();
    expect((await store.listDebug(10)).map((row) => row.id)).toEqual(['p-dead']);
  });

  it('create with non-null parentId when the parent is live inserts', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    const child = await store.create({ ...LATE, id: 'child-live', parentId: 'a', text: 'reply' });
    expect(child.parentId).toBe('a');
    expect((await store.getById('child-live'))?.id).toBe('child-live');
    expect((await store.listReplies('a')).map((row) => row.id)).toEqual(['child-live']);
  });

  it('create id-hit returns the stored reply after the parent is deleted', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'p-hit', text: 'parent' });
    const first = await store.create({ ...LATE, id: 'c-hit', parentId: 'p-hit', text: 'reply' });
    await store.markDeleted('p-hit', new Date('2026-09-01T00:00:00.000Z'), 'staff');
    const stored = await store.getById('c-hit');
    const again = await store.create({ ...LATE, id: 'c-hit', parentId: 'p-hit', text: 'other' });
    expect(again.id).toBe(first.id);
    expect(again.text).toBe('reply');
    expect(again).toEqual(stored);
    expect((await store.listDebug(10)).filter((row) => row.id === 'c-hit')).toHaveLength(1);
  });

  it('create with parentId null or undefined inserts a top-level row', async () => {
    const store = new InMemoryMessageStore();
    const withNull = await store.create({ ...EARLY, id: 'top-null', parentId: null });
    expect(withNull.parentId).toBeNull();
    expect((await store.getById('top-null'))?.id).toBe('top-null');
    const withUndef = await store.create({
      ...EARLY,
      id: 'top-undef',
      parentId: undefined as unknown as string | null,
    });
    expect(withUndef.parentId).toBeNull();
    expect((await store.listLatest(10)).map((row) => row.id).sort()).toEqual([
      'top-null',
      'top-undef',
    ]);
  });

  it('updates signed events, publish state, and sats', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    expect(await store.updateSignedEvent('a', 'ee'.repeat(32), { id: 'ee'.repeat(32) })).toBe(true);
    await store.create(LATE);
    expect(await store.updateSignedEvent('b', 'ee'.repeat(32), { id: 'ee'.repeat(32) })).toBe(
      false,
    );
    expect(await store.updateSignedEvent('missing', 'ff'.repeat(32), {})).toBe(false);
    await store.updatePublishState('a', 'published', 'public');
    await store.addSats('a', 21, null);
    const row = await store.getById('a');
    expect(row?.eventId).toBe('ee'.repeat(32));
    expect(row?.nostrPublishState).toBe('published');
    expect(row?.sats).toBe(21);
    const unpublished = await store.claimUnpublished(10, 1_000, 60_000);
    expect(unpublished).toEqual([]);
  });

  it('updateText rewrites text and leaves sats and eventId unchanged', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, eventId: 'ee'.repeat(32), sats: 21 });
    const updated = await store.updateText('a', 'bio');
    if (typeof updated !== 'object' || updated === null) {
      throw new Error('expected a message row');
    }
    expect(updated.text).toBe('bio');
    expect(updated.sats).toBe(21);
    expect(updated.eventId).toBe('ee'.repeat(32));
    const stored = await store.getById('a');
    expect(stored?.text).toBe('bio');
    expect(stored?.sats).toBe(21);
    expect(stored?.eventId).toBe('ee'.repeat(32));
    expect(updated).not.toBe(stored);
    expect(await store.updateText('missing', 'x')).toBeUndefined();
  });

  it('updatePhoto sets and clears bytes without changing sats or eventId', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, eventId: 'ee'.repeat(32), sats: 21 });
    const updated = await store.updatePhoto('a', JPEG);
    expect(updated?.hasPhoto).toBe(true);
    expect(updated?.photoTakenAts).toEqual([null]);
    expect(updated?.sats).toBe(21);
    expect(updated?.eventId).toBe('ee'.repeat(32));
    expect(updated?.text).toBe('first');
    const photo = await store.getPhoto('a');
    expect(photo).toEqual(JPEG);
    expect(photo?.bytes).not.toBe(JPEG.bytes);
    const stored = await store.getById('a');
    expect(stored?.hasPhoto).toBe(true);
    expect(stored?.sats).toBe(21);
    expect(stored?.eventId).toBe('ee'.repeat(32));
    expect(updated).not.toBe(stored);
    const timed = await store.updatePhoto('a', {
      ...JPEG,
      takenAt: '2020-01-01T00:00:00+00:00',
    });
    expect(timed?.photoTakenAts).toEqual(['2020-01-01T00:00:00+00:00']);
    expect(await store.getPhoto('a')).toEqual({
      ...JPEG,
      takenAt: '2020-01-01T00:00:00+00:00',
    });
    const cleared = await store.updatePhoto('a', null);
    expect(cleared?.hasPhoto).toBe(false);
    expect(cleared?.photoTakenAts).toEqual([]);
    expect(cleared?.sats).toBe(21);
    expect(cleared?.eventId).toBe('ee'.repeat(32));
    expect(await store.getPhoto('a')).toBeNull();
    expect((await store.getById('a'))?.hasPhoto).toBe(false);
    expect(await store.updatePhoto('missing', JPEG)).toBeUndefined();
  });

  it('replacePhotos sets, adds an extra, and clears without changing sats or eventId', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, eventId: 'ee'.repeat(32), sats: 21, hasVideo: true });
    expect(await store.replacePhotos('missing', [JPEG])).toBeUndefined();
    const one = await store.replacePhotos('a', [JPEG]);
    expect(one?.hasPhoto).toBe(true);
    expect(one?.photoCount).toBe(1);
    expect(one?.sats).toBe(21);
    expect(one?.eventId).toBe('ee'.repeat(32));
    const two = await store.replacePhotos('a', [
      { ...JPEG, takenAt: '2020-01-01T00:00:00+00:00' },
      JPEG2,
      { ...JPEG2, takenAt: '2021-02-02T00:00:00+00:00' },
    ]);
    expect(two?.photoCount).toBe(3);
    expect(two?.photoTakenAts).toEqual([
      '2020-01-01T00:00:00+00:00',
      null,
      '2021-02-02T00:00:00+00:00',
    ]);
    expect(await store.listExtraPhotos('a')).toEqual([
      JPEG2,
      { ...JPEG2, takenAt: '2021-02-02T00:00:00+00:00' },
    ]);
    const cleared = await store.replacePhotos('a', []);
    expect(cleared?.hasPhoto).toBe(false);
    expect(cleared?.photoCount).toBe(0);
    expect(await store.listExtraPhotos('a')).toEqual([]);
  });

  it('getPhotoContentTypes returns the types of photo 0 and the extras in index order', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, hasPhoto: true }]);
    expect(await store.getPhotoContentTypes('a')).toEqual({ photo: null, extras: [] });
    await store.replacePhotos('a', [
      { contentType: 'image/png', bytes: new Uint8Array([1]) },
      JPEG2,
      { contentType: 'image/webp', bytes: new Uint8Array([2]) },
    ]);
    expect(await store.getPhotoContentTypes('a')).toEqual({
      photo: 'image/png',
      extras: [
        { index: 1, contentType: 'image/jpeg' },
        { index: 2, contentType: 'image/webp' },
      ],
    });
    expect(await store.getPhotoContentTypes('missing')).toEqual({ photo: null, extras: [] });
  });

  it.each([0, 1, 2])(
    'getPhotoContentTypes and getPhotoSet leave out an unrecognized type at index %i and keep the stored index of the stills after it',
    async (bad) => {
      const store = new InMemoryMessageStore([{ ...EARLY, hasPhoto: true }]);
      const gif = { contentType: 'image/gif', bytes: new Uint8Array([7]) } as unknown as ForumPhoto;
      const stills: ForumPhoto[] = [
        { contentType: 'image/png', bytes: new Uint8Array([1]) },
        JPEG2,
        { contentType: 'image/webp', bytes: new Uint8Array([2]) },
        { contentType: 'image/png', bytes: new Uint8Array([3]) },
      ];
      stills[bad] = gif;
      await store.replacePhotos('a', stills);
      const kept = [0, 1, 2, 3].filter((index) => index !== bad);
      const extras = kept.filter((index) => index > 0);
      expect(await store.getPhotoContentTypes('a')).toEqual({
        photo: bad === 0 ? null : 'image/png',
        extras: extras.map((index) => ({ index, contentType: stills[index]!.contentType })),
      });
      expect(await store.getPhotoSet('a')).toEqual({
        photo: bad === 0 ? null : stills[0],
        extras: extras.map((index) => ({ index, photo: stills[index] })),
      });
    },
  );

  it('photoRevision rises once per write that changes the recognized stills', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, hasPhoto: true }]);
    const png: ForumPhoto = { contentType: 'image/png', bytes: new Uint8Array([1]) };
    const gif = { contentType: 'image/gif', bytes: new Uint8Array([1]) } as unknown as ForumPhoto;
    expect(store.photoRevision('a')).toBe(0);
    expect(store.photoRevision('missing')).toBe(0);
    // A write that stores the same stills is no change.
    await store.replacePhotos('a', []);
    expect(store.photoRevision('a')).toBe(0);
    await store.replacePhotos('a', [png]);
    expect(store.photoRevision('a')).toBe(1);
    // The same still again, as a fresh copy of the bytes.
    await store.updatePhoto('a', { ...png, bytes: png.bytes.slice() });
    expect(store.photoRevision('a')).toBe(1);
    // Same count, other bytes / other type / other stored index.
    await store.updatePhoto('a', { contentType: 'image/png', bytes: new Uint8Array([2]) });
    expect(store.photoRevision('a')).toBe(2);
    await store.updatePhoto('a', { contentType: 'image/webp', bytes: new Uint8Array([2]) });
    expect(store.photoRevision('a')).toBe(3);
    const dated: ForumPhoto = { ...png, takenAt: '2026-08-01T10:00:00' };
    await store.replacePhotos('a', [gif, dated]);
    expect(store.photoRevision('a')).toBe(4);
    // An unrecognized still is not part of the set, so swapping it is no change.
    await store.replacePhotos('a', [{ ...gif, bytes: new Uint8Array([9]) }, dated]);
    expect(store.photoRevision('a')).toBe(4);
    expect((await store.updatePhoto('a', null))?.photoTakenAts).toEqual(['2026-08-01T10:00:00']);
    expect(store.photoRevision('a')).toBe(4);
    await store.replacePhotos('a', [png, JPEG2]);
    expect(store.photoRevision('a')).toBe(5);
    expect((await store.updatePhoto('a', png))?.photoTakenAts).toEqual([null, null]);
    expect(store.photoRevision('a')).toBe(5);
    expect(await store.updatePhoto('missing', png)).toBeUndefined();
    expect(await store.replacePhotos('missing', [png])).toBeUndefined();
    expect(store.photoRevision('missing')).toBe(0);
    // create stores the stills of a new note; a note without photos stays 0.
    await store.create({ ...LATE, hasPhoto: true }, png, undefined, [JPEG2]);
    expect(store.photoRevision('b')).toBe(1);
    await store.create({ ...TIE_HIGH, text: 'plain' });
    expect(store.photoRevision('z')).toBe(0);
    // A delete removes the stills; the revision stays and still rises.
    expect(await store.deleteById('b')).toBe(true);
    expect(store.photoRevision('b')).toBe(2);
    expect(await store.deleteById('z')).toBe(true);
    expect(store.photoRevision('z')).toBe(0);
  });

  it('getPhotoSet copies photo 0 and the extras in one step', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, hasPhoto: true }]);
    expect(await store.getPhotoSet('a')).toEqual({ photo: null, extras: [] });
    const png: ForumPhoto = { contentType: 'image/png', bytes: new Uint8Array([1]) };
    const webp: ForumPhoto = { contentType: 'image/webp', bytes: new Uint8Array([2]) };
    await store.replacePhotos('a', [png, JPEG2, webp]);
    // The set is taken when the call starts: a swap before the result is
    // awaited does not mix photo 0 of one set with the extras of another.
    const pending = store.getPhotoSet('a');
    await store.replacePhotos('a', [webp]);
    const set = await pending;
    expect(set).toEqual({
      photo: png,
      extras: [
        { index: 1, photo: JPEG2 },
        { index: 2, photo: webp },
      ],
    });
    const current = await store.getPhotoSet('a');
    expect(current).toEqual({ photo: webp, extras: [] });
    // Copies: changing the result does not change the store.
    current.photo!.bytes[0] = 9;
    expect((await store.getPhotoSet('a')).photo?.bytes).toEqual(new Uint8Array([2]));
    expect(await store.getPhotoSet('missing')).toEqual({ photo: null, extras: [] });
  });

  it('create keeps a top-level shop account and clears one on a reply', async () => {
    const store = new InMemoryMessageStore();
    const account = { id: 'shop-acc', username: 'luna', name: 'Luna' };
    const shop = await store.create({
      ...EARLY,
      id: 'shop',
      text: 'Cafe #21GiftsShop',
      shopAccount: account,
    });
    expect(shop.shopAccount).toEqual(account);
    const reply = await store.create({
      ...EARLY,
      id: 'reply',
      parentId: 'shop',
      shopAccount: account,
    });
    expect(reply.shopAccount).toBeNull();
  });

  it('writes text, place, and shop-account history only when the value changes', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, text: 'Cafe #21GiftsShop' });
    const textEdit = {
      id: 'e-text',
      messageId: 'a',
      actorId: 'staff',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
      field: 'text' as const,
      before: 'Cafe #21GiftsShop',
      after: 'Cafe Sol #21GiftsShop',
    };
    expect(await store.updateText('missing', 'x', textEdit)).toBeUndefined();
    expect(await store.listEdits('a')).toEqual([]);
    await store.updateText('a', 'Cafe #21GiftsShop', textEdit);
    expect(await store.listEdits('a')).toEqual([]);
    await store.updateText('a', 'Cafe Sol #21GiftsShop', textEdit);
    expect((await store.listEdits('a')).map((item) => item.id)).toEqual(['e-text']);
    const placeEdit = {
      id: 'e-place',
      messageId: 'a',
      actorId: 'staff',
      createdAt: new Date('2026-08-03T00:00:00.000Z'),
      field: 'place' as const,
      before: null,
      after: { lat: 1, lng: 2, label: 'Luna', address: null },
    };
    expect(await store.setPlace('missing', null, placeEdit)).toBe(false);
    await store.setPlace('a', null, placeEdit);
    expect(await store.listEdits('a')).toHaveLength(1);
    await store.setPlace('a', { lat: 1, lng: 2, label: 'Luna', address: null }, placeEdit);
    const account = { id: 'shop-acc', username: 'luna', name: 'Luna' };
    const accountEdit = {
      id: 'e-shop',
      messageId: 'a',
      actorId: 'staff',
      createdAt: new Date('2026-08-04T00:00:00.000Z'),
      field: 'shop_account' as const,
      before: null,
      after: account,
    };
    expect(await store.setShopAccount('missing', account, accountEdit)).toBe(false);
    await store.setShopAccount('a', null, accountEdit);
    await store.setShopAccount('a', account, accountEdit);
    expect((await store.listEdits('a')).map((item) => item.field)).toEqual([
      'shop_account',
      'place',
      'text',
    ]);
    const renamed = { id: 'shop-acc', username: 'luna-new', name: 'Cafe Luna' };
    await store.setShopAccount('a', renamed, {
      ...accountEdit,
      id: 'e-rename',
      before: account,
      after: renamed,
    });
    expect((await store.listEdits('a')).map((item) => item.id)).not.toContain('e-rename');
    expect((await store.getById('a'))?.shopAccount).toEqual(renamed);
  });

  it('pads a listed photo that has no stored capture time', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, hasPhoto: true }]);
    expect((await store.getById('a'))?.photoTakenAts).toEqual([null]);
  });

  it('getByIds reads several rows like getById and leaves out missing ids', async () => {
    const store = new InMemoryMessageStore([{ ...EARLY, hasPhoto: true }, LATE]);
    expect(await store.getByIds([])).toEqual([]);
    const rows = await store.getByIds(['b', 'missing', 'a']);
    expect(rows.map((row) => row.id).sort()).toEqual(['a', 'b']);
    expect(rows.find((row) => row.id === 'a')).toEqual(await store.getById('a'));
    rows[0]!.text = 'changed';
    expect((await store.getById(rows[0]!.id))?.text).not.toBe('changed');
  });

  it('getById and claimUnsigned lease a row', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    expect((await store.getById('a'))?.text).toBe('first');
    const claimed = await store.claimUnsigned(10, 1_000, 60_000);
    expect(claimed.map((row) => row.id)).toEqual(['a']);
    const again = await store.claimUnsigned(10, 1_000, 60_000);
    expect(again).toEqual([]);
    await store.create(LATE);
    const one = await store.claimUnsigned(1, 2_000_000, 60_000);
    expect(one).toHaveLength(1);
  });

  it('reclaims an unsigned row at the exact lease expiry', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    expect((await store.claimUnsigned(10, 1_000, 60_000)).map((row) => row.id)).toEqual(['a']);
    expect(await store.claimUnsigned(10, 60_999, 60_000)).toEqual([]);
    expect((await store.claimUnsigned(10, 61_000, 60_000)).map((row) => row.id)).toEqual(['a']);
  });

  it('claimUnsigned skips published rows even when eventId is null', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, nostrPublishState: 'published' });
    expect(await store.claimUnsigned(10, 1_000, 60_000)).toEqual([]);
  });

  it('getByEventId returns the row for a stored eventId and undefined when missing', async () => {
    const store = new InMemoryMessageStore();
    const eventId = 'ee'.repeat(32);
    await store.create({ ...EARLY, eventId });
    expect((await store.getByEventId(eventId))?.id).toBe('a');
    expect(await store.getByEventId('ff'.repeat(32))).toBeUndefined();
  });

  it('recordZapReceipt adds sats once per receiptEventId', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    expect(await store.recordZapReceipt('r1', 'a', 21, null)).toBe(true);
    expect((await store.getById('a'))?.sats).toBe(21);
    expect((await store.getById('a'))?.receivedSats).toBe(0);
    expect(await store.recordZapReceipt('r1', 'a', 21, null)).toBe(false);
    expect((await store.getById('a'))?.sats).toBe(21);
  });

  it('recordZapReceipt on a reply leaves sats and increases receivedSats', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.create({
      ...LATE,
      id: 'reply',
      parentId: 'a',
      sats: 21000,
    });
    const createdReply = await store.getById('reply');
    const amountUsd = createdReply?.amountUsd;
    const amountChf = createdReply?.amountChf;
    const amountEur = createdReply?.amountEur;
    const amountPhp = createdReply?.amountPhp;
    expect(
      await store.recordZapReceipt('r-reply', 'reply', 100, {
        usd: '0.10',
        chf: null,
        eur: '0.09',
        php: null,
      }),
    ).toBe(true);
    const reply = await store.getById('reply');
    expect(reply?.sats).toBe(21000);
    expect(reply?.amountUsd).toBe(amountUsd);
    expect(reply?.amountChf).toBe(amountChf);
    expect(reply?.amountEur).toBe(amountEur);
    expect(reply?.amountPhp).toBe(amountPhp);
    expect(reply?.receivedSats).toBe(100);
    expect(reply?.receivedAmountUsd).toBe('0.10');
    expect(reply?.receivedAmountChf).toBeNull();
    expect(reply?.receivedAmountEur).toBe('0.09');
    expect(reply?.receivedAmountPhp).toBeNull();
    expect((await store.getById('a'))?.sats).toBe(0);
    expect(await store.recordZapReceipt('r-reply', 'reply', 100, null)).toBe(false);
    expect((await store.getById('reply'))?.receivedSats).toBe(100);
  });

  it('addReceivedSats folds received fiat and is a no-op for a missing id', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.create({ ...LATE, id: 'reply', parentId: 'a', sats: 21 });
    const createdReply = await store.getById('reply');
    const amountUsd = createdReply?.amountUsd;
    const amountChf = createdReply?.amountChf;
    const amountEur = createdReply?.amountEur;
    const amountPhp = createdReply?.amountPhp;
    await store.addReceivedSats('reply', 7, { usd: '1.00', chf: null, eur: '0.90', php: null });
    const reply = await store.getById('reply');
    expect(reply?.sats).toBe(21);
    expect(reply?.amountUsd).toBe(amountUsd);
    expect(reply?.amountChf).toBe(amountChf);
    expect(reply?.amountEur).toBe(amountEur);
    expect(reply?.amountPhp).toBe(amountPhp);
    expect(reply?.receivedSats).toBe(7);
    expect(reply?.receivedAmountUsd).toBe('1.00');
    expect(reply?.receivedAmountEur).toBe('0.90');
    await store.addReceivedSats('reply', 0, { usd: '9.00', chf: '9.00', eur: '9.00', php: '9.00' });
    expect((await store.getById('reply'))?.receivedAmountUsd).toBe('1.00');
    await store.addReceivedSats('missing', 21, { usd: '1.00', chf: null, eur: null, php: null });
    expect(await store.getById('missing')).toBeUndefined();
  });

  it('claimZapPayment allows idempotent re-claims and rejects another receipt id', async () => {
    const store = new InMemoryMessageStore();
    const at = new Date('2026-09-18T12:00:00.000Z');
    const paymentHash = 'AB'.repeat(32);
    expect(await store.claimZapPayment(paymentHash, 'receipt-a', at)).toBe(true);
    expect(await store.claimZapPayment(paymentHash, 'receipt-a', at)).toBe(true);
    expect(await store.claimZapPayment(paymentHash.toLowerCase(), 'receipt-b', at)).toBe(false);
  });

  it('zapPaymentReceiptId reads the claim owner without claiming', async () => {
    const store = new InMemoryMessageStore();
    const paymentHash = 'CD'.repeat(32);
    expect(await store.zapPaymentReceiptId(paymentHash)).toBeUndefined();
    expect(await store.claimZapPayment(paymentHash, 'receipt-a', new Date(0))).toBe(true);
    expect(await store.zapPaymentReceiptId(paymentHash.toLowerCase())).toBe('receipt-a');
  });

  it('lists zap receipts by event id descending', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.recordZapReceipt('aa', 'a', 1, null);
    await store.recordZapReceipt('cc', 'a', 3, null);
    await store.recordZapReceipt('bb', 'a', 2, null);
    expect((await store.listZapReceipts(10)).map((row) => row.eventId)).toEqual(['cc', 'bb', 'aa']);
    expect(await store.listZapReceipts(2)).toHaveLength(2);
    const older = new Date('2026-09-01T00:00:00.000Z');
    const newer = new Date('2026-09-02T00:00:00.000Z');
    expect(await store.claimZapPayment('aa'.repeat(32), 'aa', older)).toBe(true);
    expect(await store.claimZapPayment('bb'.repeat(32), 'bb', newer)).toBe(true);
    expect(await store.claimZapPayment('cc'.repeat(32), 'cc', newer)).toBe(true);
    expect((await store.listZapPayments(10)).map((row) => row.paymentHash)).toEqual([
      'cc'.repeat(32),
      'bb'.repeat(32),
      'aa'.repeat(32),
    ]);
  });

  it('tracks gift-reply receipts and finds ok invoices', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.recordZapReceipt('r-gift', 'a', 21, null);
    await store.updateZapReceiptGift('r-gift', { payerAccountId: 'payer' });
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([
      {
        receiptEventId: 'r-gift',
        messageId: 'a',
        sats: 21,
        payerAccountId: 'payer',
        payerPubkey: null,
        zapRequestId: null,
        receiptCreatedAt: null,
        comment: '',
      },
    ]);
    expect(await store.getZapReceiptGift('r-gift')).toEqual({
      receiptEventId: 'r-gift',
      messageId: 'a',
      sats: 21,
      payerAccountId: 'payer',
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
      comment: '',
    });
    await store.updateZapReceiptGift('r-gift', { comment: 'hi' });
    expect((await store.getZapReceiptGift('r-gift'))?.comment).toBe('hi');
    expect(await store.getZapReceiptGift('missing')).toBeUndefined();
    await store.updateZapReceiptGift('r-gift', { giftReplyId: 'reply-1' });
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([]);
    await store.updateZapReceiptGift('missing', { payerAccountId: 'x' });
    const invoice: MessageInvoiceAttempt = {
      id: 'inv-ok',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      messageId: 'a',
      payerAccountId: 'payer',
      authorAccountId: 'a',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'hi' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc21',
      paymentHash: '11'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt({ ...invoice, result: 'not_zap', id: 'inv-bad' });
    await store.recordInvoiceAttempt({
      ...invoice,
      id: 'inv-newer',
      createdAt: new Date('2026-08-29T12:00:00.000Z'),
      heart: true,
    });
    await store.recordInvoiceAttempt(invoice);
    const olderSameTime: MessageInvoiceAttempt = {
      ...invoice,
      id: 'inv-older',
      createdAt: invoice.createdAt,
      paymentHash: '11'.repeat(32),
      pr: 'lnbc21',
    };
    await store.recordInvoiceAttempt(olderSameTime);
    expect((await store.findOkInvoiceByPaymentHash('11'.repeat(32)))?.id).toBe('inv-newer');
    expect((await store.findOkInvoiceByPaymentHash('11'.repeat(32)))?.heart).toBe(true);
    expect((await store.findOkInvoiceByPr('lnbc21'))?.id).toBe('inv-newer');
    expect(await store.findOkInvoiceByPaymentHash('22'.repeat(32))).toBeUndefined();
    expect(await store.findOkInvoiceByPr('lnbc-miss')).toBeUndefined();
  });

  it('lists an external payer receipt awaiting its gift reply', async () => {
    const store = new InMemoryMessageStore();
    const receiptCreatedAtSeconds = 1_758_196_800;
    await store.create(EARLY);
    await store.recordZapReceipt('r-external-gift', 'a', 21, null);
    await store.updateZapReceiptGift('r-external-gift', { payerPubkey: '81'.repeat(32) });
    await store.recordZapIngest({
      id: 'ingest-external-gift',
      createdAt: new Date('2026-09-18T10:00:00Z'),
      receiptId: 'r-external-gift',
      noteEventId: '82'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: '83'.repeat(32),
      receipt: { id: 'r-external-gift', created_at: receiptCreatedAtSeconds },
    });
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([
      {
        receiptEventId: 'r-external-gift',
        messageId: 'a',
        sats: 21,
        payerAccountId: null,
        payerPubkey: '81'.repeat(32),
        zapRequestId: null,
        receiptCreatedAt: new Date(receiptCreatedAtSeconds * 1000),
        comment: '',
      },
    ]);
  });

  it('derives awaiting gift-reply receiptCreatedAt from the newest indexed ingest', async () => {
    const store = new InMemoryMessageStore();
    const oldestSeconds = 1_758_193_200;
    const olderSeconds = 1_758_196_800;
    const newerSeconds = 1_758_200_400;
    await store.create(EARLY);
    await store.recordZapReceipt('r-gift-newest', 'a', 21, null);
    await store.updateZapReceiptGift('r-gift-newest', { payerAccountId: 'payer' });
    await store.recordZapIngest({
      id: 'ingest-gift-older',
      createdAt: new Date('2026-09-18T10:00:00Z'),
      receiptId: 'r-gift-newest',
      noteEventId: '82'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: '83'.repeat(32),
      receipt: { id: 'older', created_at: olderSeconds },
    });
    await store.recordZapIngest({
      id: 'ingest-gift-newer',
      createdAt: new Date('2026-09-18T11:00:00Z'),
      receiptId: 'r-gift-newest',
      noteEventId: '82'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: '83'.repeat(32),
      receipt: { id: 'newer', created_at: newerSeconds },
    });
    await store.recordZapIngest({
      id: 'ingest-gift-oldest',
      createdAt: new Date('2026-09-18T09:00:00Z'),
      receiptId: 'r-gift-newest',
      noteEventId: '82'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: '83'.repeat(32),
      receipt: { id: 'oldest', created_at: oldestSeconds },
    });
    expect(await store.listZapReceiptsAwaitingGiftReply(10)).toEqual([
      {
        receiptEventId: 'r-gift-newest',
        messageId: 'a',
        sats: 21,
        payerAccountId: 'payer',
        payerPubkey: null,
        zapRequestId: null,
        receiptCreatedAt: new Date(newerSeconds * 1000),
        comment: '',
      },
    ]);
  });

  it('attributes external receipts once and keeps entitlement through dequeue', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.recordZapReceipt('receipt-a', 'a', 21, null);
    await store.recordZapReceipt('receipt-b', 'a', 1, null);
    expect(
      await store.attributeZapReceipt('receipt-a', {
        payerPubkey: 'AA',
        zapRequestId: 'request-1',
        comment: 'thanks',
      }),
    ).toBe(true);
    expect(
      await store.attributeZapReceipt('receipt-b', {
        payerPubkey: 'bb',
        zapRequestId: 'request-1',
        comment: 'replay',
      }),
    ).toBe(false);
    expect(
      await store.attributeZapReceipt('missing', {
        payerPubkey: 'bb',
        zapRequestId: 'request-2',
        comment: '',
      }),
    ).toBe(false);
    await store.recordZapper('AA', 'receipt-a', new Date('2026-09-18T10:00:00Z'));
    await store.recordZapper('aa', 'receipt-b', new Date('2026-09-18T11:00:00Z'));
    await store.updateZapReceiptGift('receipt-a', { payerPubkey: null });
    expect(await store.listZapperPubkeys()).toEqual(['aa']);
    expect(await store.listZappers(10)).toEqual([
      {
        pubkey: 'aa',
        receiptEventId: 'receipt-a',
        createdAt: new Date('2026-09-18T10:00:00Z'),
      },
    ]);
    expect((await store.getZapReceiptGift('receipt-a'))?.zapRequestId).toBe('request-1');
  });

  it('isZapperPubkey is true after recordZapper and compares pubkeys case-insensitively', async () => {
    const store = new InMemoryMessageStore();
    expect(await store.isZapperPubkey('AA')).toBe(false);
    await store.recordZapper('AA', 'receipt-a', new Date('2026-09-18T10:00:00Z'));
    expect(await store.isZapperPubkey('AA')).toBe(true);
    expect(await store.isZapperPubkey('aa')).toBe(true);
    expect(await store.isZapperPubkey('bb')).toBe(false);
  });

  it('allows idempotent re-attribution of an in-memory receipt and refreshes payer details', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.recordZapReceipt('receipt-a', 'a', 21, null);
    await store.attributeZapReceipt('receipt-a', {
      payerPubkey: 'AA',
      zapRequestId: 'request-1',
      comment: 'first',
    });

    expect(
      await store.attributeZapReceipt('receipt-a', {
        payerPubkey: 'BB',
        zapRequestId: 'request-1',
        comment: 'updated',
      }),
    ).toBe(true);
    expect(await store.getZapReceiptGift('receipt-a')).toEqual({
      receiptEventId: 'receipt-a',
      messageId: 'a',
      sats: 21,
      payerAccountId: null,
      payerPubkey: 'bb',
      zapRequestId: 'request-1',
      giftReplyId: null,
      comment: 'updated',
    });
  });

  it('rejects a different request id for an attributed in-memory receipt without changes', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.recordZapReceipt('receipt-a', 'a', 21, null);
    await store.attributeZapReceipt('receipt-a', {
      payerPubkey: 'AA',
      zapRequestId: 'request-1',
      comment: 'first',
    });
    const before = await store.getZapReceiptGift('receipt-a');
    expect(before).toMatchObject({
      payerPubkey: 'aa',
      zapRequestId: 'request-1',
      comment: 'first',
    });

    expect(
      await store.attributeZapReceipt('receipt-a', {
        payerPubkey: 'BB',
        zapRequestId: 'request-2',
        comment: 'replacement',
      }),
    ).toBe(false);
    expect(await store.getZapReceiptGift('receipt-a')).toEqual(before);
  });

  it('lists unattributed indexed receipts and manages external blocks', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.recordZapReceipt('receipt-a', 'a', 21, null);
    await store.recordZapIngest({
      id: 'ingest-a',
      createdAt: new Date('2026-09-18T10:00:00Z'),
      receiptId: 'receipt-a',
      noteEventId: 'ee'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'ff'.repeat(32),
      receipt: { id: 'receipt-a' },
    });
    await store.recordZapReceipt('receipt-attributed', 'a', 2, null);
    await store.updateZapReceiptGift('receipt-attributed', { payerAccountId: 'payer' });
    await store.recordZapIngest({
      id: 'ingest-attributed',
      createdAt: new Date('2026-09-18T10:01:00Z'),
      receiptId: 'receipt-attributed',
      noteEventId: '93'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 2,
      receiptPubkey: '94'.repeat(32),
      receipt: { id: 'receipt-attributed' },
    });
    await store.recordZapReceipt('receipt-rejected', 'a', 1, null);
    await store.recordZapIngest({
      id: 'ingest-rejected',
      createdAt: new Date('2026-09-18T10:02:00Z'),
      receiptId: 'receipt-rejected',
      noteEventId: '95'.repeat(32),
      messageId: 'a',
      outcome: 'rejected',
      reason: 'invalid',
      amountSats: 1,
      receiptPubkey: '96'.repeat(32),
      receipt: { id: 'receipt-rejected' },
    });
    expect(await store.listUnattributedIndexedReceipts(10)).toEqual([
      {
        receiptEventId: 'receipt-a',
        messageId: 'a',
        sats: 21,
        createdAt: new Date('2026-09-18T10:00:00Z'),
        receipt: { id: 'receipt-a' },
      },
    ]);
    await store.blockPubkeyAndHideRows(
      'AA',
      new Date('2026-09-18T11:00:00Z'),
      'staff',
      'external-1',
    );
    await store.blockPubkeyAndHideRows(
      'aa',
      new Date('2026-09-18T12:00:00Z'),
      'other',
      'external-2',
    );
    expect(await store.isPubkeyBlocked('AA')).toBe(true);
    expect(await store.isPubkeyBlocked('bb')).toBe(false);
    expect(await store.listBlockedPubkeys()).toEqual(['aa']);
    expect(await store.listBlockedPubkeyRows(1)).toEqual([
      {
        pubkey: 'aa',
        blockedAt: new Date('2026-09-18T11:00:00Z'),
        blockedBy: 'staff',
        messageId: 'external-1',
      },
    ]);
    expect(await store.unblockPubkeyByMessage('other')).toBe(false);
    expect(await store.unblockPubkeyByMessage('external-1')).toBe(true);
    expect(await store.isPubkeyBlocked('aa')).toBe(false);
    expect(await store.listBlockedPubkeys()).toEqual([]);
  });

  it('lists one unattributed indexed receipt from the newest ingest', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.recordZapReceipt('receipt-dup', 'a', 21, null);
    await store.recordZapIngest({
      id: 'ingest-older',
      createdAt: new Date('2026-09-18T10:00:00Z'),
      receiptId: 'receipt-dup',
      noteEventId: 'ee'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'ff'.repeat(32),
      receipt: { id: 'older' },
    });
    await store.recordZapIngest({
      id: 'ingest-newer',
      createdAt: new Date('2026-09-18T11:00:00Z'),
      receiptId: 'receipt-dup',
      noteEventId: 'ee'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'ff'.repeat(32),
      receipt: { id: 'newer' },
    });
    await store.recordZapReceipt('receipt-tie', 'a', 7, null);
    const tiedAt = new Date('2026-09-18T10:00:00Z');
    await store.recordZapIngest({
      id: 'ingest-tie-a',
      createdAt: tiedAt,
      receiptId: 'receipt-tie',
      noteEventId: 'ee'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 7,
      receiptPubkey: 'ff'.repeat(32),
      receipt: { id: 'lower-id' },
    });
    await store.recordZapIngest({
      id: 'ingest-tie-z',
      createdAt: tiedAt,
      receiptId: 'receipt-tie',
      noteEventId: 'ee'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 7,
      receiptPubkey: 'ff'.repeat(32),
      receipt: { id: 'higher-id' },
    });
    await store.recordZapIngest({
      id: 'ingest-oldest',
      createdAt: new Date('2026-09-18T09:00:00Z'),
      receiptId: 'receipt-dup',
      noteEventId: 'ee'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'ff'.repeat(32),
      receipt: { id: 'oldest' },
    });
    await store.recordZapIngest({
      id: 'ingest-tie-0',
      createdAt: tiedAt,
      receiptId: 'receipt-tie',
      noteEventId: 'ee'.repeat(32),
      messageId: 'a',
      outcome: 'indexed',
      reason: null,
      amountSats: 7,
      receiptPubkey: 'ff'.repeat(32),
      receipt: { id: 'lowest-id' },
    });
    expect(await store.listUnattributedIndexedReceipts(10)).toEqual([
      {
        receiptEventId: 'receipt-dup',
        messageId: 'a',
        sats: 21,
        createdAt: new Date('2026-09-18T11:00:00Z'),
        receipt: { id: 'newer' },
      },
      {
        receiptEventId: 'receipt-tie',
        messageId: 'a',
        sats: 7,
        createdAt: tiedAt,
        receipt: { id: 'higher-id' },
      },
    ]);
  });

  it('uses secondary keys for strict receipt cursors on timestamp ties', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    const tiedAt = new Date('2026-09-18T10:00:00Z');
    for (const receiptId of ['receipt-a', 'receipt-z']) {
      await store.recordZapReceipt(receiptId, 'a', 21, null);
      await store.recordZapIngest({
        id: `ingest-${receiptId}`,
        createdAt: tiedAt,
        receiptId,
        noteEventId: 'ee'.repeat(32),
        messageId: 'a',
        outcome: 'indexed',
        reason: null,
        amountSats: 21,
        receiptPubkey: 'ff'.repeat(32),
        receipt: { id: receiptId },
      });
    }
    await store.recordZapper('aa', 'receipt-a', tiedAt);
    await store.recordZapper('bb', 'receipt-z', tiedAt);
    await store.blockPubkeyAndHideRows('cc', tiedAt, 'staff', 'external-c');
    await store.blockPubkeyAndHideRows('dd', tiedAt, 'staff', 'external-d');

    const firstPage = await store.listUnattributedIndexedReceipts(1);
    expect(firstPage[0]?.receiptEventId).toBe('receipt-z');
    const first = firstPage[0];
    expect(first).toBeDefined();
    if (first === undefined) {
      throw new Error('expected first receipt page');
    }
    expect(
      (
        await store.listUnattributedIndexedReceipts(1, {
          createdAt: first.createdAt,
          eventId: first.receiptEventId,
        })
      )[0]?.receiptEventId,
    ).toBe('receipt-a');
    expect((await store.listZappers(1))[0]?.pubkey).toBe('bb');
    expect((await store.listBlockedPubkeyRows(1))[0]?.pubkey).toBe('dd');
  });

  it('atomically blocks an external pubkey and hides only its live external rows', async () => {
    const pubkey = 'ab'.repeat(32);
    const firstAt = new Date('2026-09-18T00:00:00Z');
    const secondAt = new Date('2026-09-19T00:00:00Z');
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'external-a', accountId: null, authorPubkey: pubkey });
    await store.create({ ...LATE, id: 'external-b', accountId: null, authorPubkey: pubkey });
    await store.create({
      ...LATE,
      id: 'external-hidden',
      accountId: null,
      authorPubkey: pubkey,
      deletedAt: new Date('2026-09-17T00:00:00Z'),
      deletedBy: 'older',
    });
    await store.create({
      ...LATE,
      id: 'external-other',
      accountId: null,
      authorPubkey: 'cd'.repeat(32),
    });
    await store.create({
      ...LATE,
      id: 'external-anonymous',
      accountId: null,
      authorPubkey: null,
    });
    await store.create({ ...LATE, id: 'member-signed', authorPubkey: pubkey });

    expect(
      await store.blockPubkeyAndHideRows(pubkey.toUpperCase(), firstAt, 'staff', 'external-a'),
    ).toBe(2);
    expect((await store.getById('external-a'))?.deletedAt).toEqual(firstAt);
    expect((await store.getById('external-b'))?.deletedAt).toEqual(firstAt);
    expect((await store.getById('external-b'))?.deletedBy).toBe('staff');
    expect((await store.getById('external-hidden'))?.deletedBy).toBe('older');
    expect((await store.getById('external-other'))?.deletedAt).toBeNull();
    expect((await store.getById('external-anonymous'))?.deletedAt).toBeNull();
    expect((await store.getById('member-signed'))?.deletedAt).toBeNull();

    await store.create({
      ...LATE,
      id: 'external-later',
      accountId: null,
      authorPubkey: pubkey.toUpperCase(),
    });
    expect(await store.blockPubkeyAndHideRows(pubkey, secondAt, 'other', 'external-later')).toBe(1);
    expect((await store.getById('external-later'))?.deletedAt).toEqual(secondAt);
    expect(await store.listBlockedPubkeyRows(1)).toEqual([
      {
        pubkey,
        blockedAt: firstAt,
        blockedBy: 'staff',
        messageId: 'external-a',
      },
    ]);
  });

  it('listOpenConversationZapEventIds reads e-tags from ok conversation invoices', async () => {
    const store = new InMemoryMessageStore();
    const base: MessageInvoiceAttempt = {
      id: 'inv-pn',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { tags: [['e', 'ab'.repeat(32)]] },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc',
      paymentHash: '11'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      conversationId: 'c1',
      conversationMessageId: 'cm1',
    };
    await store.recordInvoiceAttempt(base);
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-empty-tags',
      zapRequest: { tags: [] },
      conversationMessageId: 'cm2',
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-no-tags',
      zapRequest: { kind: 9734 },
      conversationMessageId: 'cm3',
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-forum',
      conversationId: null,
      conversationMessageId: null,
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-no-cm',
      conversationMessageId: null,
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-dup-e',
      conversationMessageId: 'cm-later',
    });
    expect(await store.listOpenConversationZapEventIds()).toEqual([
      { eventId: 'ab'.repeat(32), conversationMessageId: 'cm1' },
      { eventId: 'ab'.repeat(32), conversationMessageId: 'cm-later' },
    ]);
  });

  it('listPendingSigned and clearSignedEvent round-trip in memory', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.updateSignedEvent('a', 'ab'.repeat(32), { id: 'x' });
    expect((await store.listPendingSigned(10)).map((row) => row.id)).toEqual(['a']);
    await store.clearSignedEvent('a', 'ab'.repeat(32));
    expect(await store.listPendingSigned(10)).toEqual([]);
    expect((await store.getById('a'))?.eventId).toBeNull();
    await store.clearSignedEvent('missing', 'ff'.repeat(32));
    await store.updateSignedEvent('a', 'cd'.repeat(32), {
      tags: [
        ['t', 'bitcoin'],
        ['t', '21gifts'],
      ],
    });
    await store.clearSignedEvent('a', 'ab'.repeat(32));
    expect((await store.getById('a'))?.eventId).toBe('cd'.repeat(32));
    await store.updatePublishState('a', 'published', 'space');
    await store.clearSignedEvent('a', 'cd'.repeat(32));
    expect((await store.getById('a'))?.eventId).toBe('cd'.repeat(32));
  });

  it('listSignedMissingPhoto excludes rows at the publish-attempt cap', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'below-cap',
        hasPhoto: true,
        eventId: '11'.repeat(32),
        nostrEvent: { content: '' },
        nostrPublishState: 'published',
        nostrAttempts: 4,
      },
      {
        ...EARLY,
        id: 'at-cap',
        hasPhoto: true,
        eventId: '22'.repeat(32),
        nostrEvent: { content: '' },
        nostrPublishState: 'published',
        nostrAttempts: 5,
      },
    ]);

    expect((await store.listSignedMissingPhoto(10)).map((row) => row.id)).toEqual(['below-cap']);
  });

  it('listSignedMissingVideo excludes rows at the publish-attempt cap', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'below-cap',
        hasVideo: true,
        videoContentType: 'video/mp4',
        eventId: '11'.repeat(32),
        nostrEvent: { content: '' },
        nostrPublishState: 'published',
        nostrAttempts: 4,
      },
      {
        ...EARLY,
        id: 'at-cap',
        hasVideo: true,
        videoContentType: 'video/mp4',
        eventId: '22'.repeat(32),
        nostrEvent: { content: '' },
        nostrPublishState: 'published',
        nostrAttempts: 5,
      },
    ]);

    expect((await store.listSignedMissingVideo(10)).map((row) => row.id)).toEqual(['below-cap']);
  });

  it('listSignedMissingHashtags excludes rows at the publish-attempt cap', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'below-cap',
        eventId: '11'.repeat(32),
        nostrEvent: { content: 'missing hashtags' },
        nostrPublishState: 'published',
        nostrAttempts: 4,
      },
      {
        ...EARLY,
        id: 'at-cap',
        eventId: '22'.repeat(32),
        nostrEvent: { content: 'missing hashtags' },
        nostrPublishState: 'published',
        nostrAttempts: 5,
      },
    ]);

    expect((await store.listSignedMissingHashtags(10)).map((row) => row.id)).toEqual(['below-cap']);
  });

  it('resetSignedEvent counts attempts and preserves the first-attempt time', async () => {
    const existingFirstAttemptAt = 1_234_567;
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'without-first-attempt',
        eventId: '11'.repeat(32),
        nostrEvent: { content: '' },
        nostrPublishState: 'published',
        nostrAttempts: 2,
        nostrFirstAttemptAt: null,
      },
      {
        ...EARLY,
        id: 'with-first-attempt',
        eventId: '22'.repeat(32),
        nostrEvent: { content: '' },
        nostrPublishState: 'published',
        nostrAttempts: 3,
        nostrFirstAttemptAt: existingFirstAttemptAt,
      },
    ]);

    await store.resetSignedEvent('without-first-attempt', '11'.repeat(32));
    await store.resetSignedEvent('with-first-attempt', '22'.repeat(32));

    const withoutFirstAttempt = await store.getById('without-first-attempt');
    expect(withoutFirstAttempt?.nostrAttempts).toBe(3);
    expect(withoutFirstAttempt?.nostrFirstAttemptAt).toEqual(expect.any(Number));
    const withFirstAttempt = await store.getById('with-first-attempt');
    expect(withFirstAttempt?.nostrAttempts).toBe(4);
    expect(withFirstAttempt?.nostrFirstAttemptAt).toBe(existingFirstAttemptAt);
  });

  it('listSignedMissingPhoto and resetSignedEvent re-queue photo posts', async () => {
    const store = new InMemoryMessageStore();
    const jpeg: ForumPhoto = {
      contentType: 'image/jpeg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    };
    await store.create({ ...EARLY, text: '', hasPhoto: true }, jpeg);
    await store.updateSignedEvent('a', 'ab'.repeat(32), { content: '' });
    await store.updatePublishState('a', 'published', 'space');
    await store.create(
      {
        ...EARLY,
        id: 'n',
        createdAt: new Date('2026-07-01T00:00:00.000Z'),
        hasPhoto: true,
        eventId: '11'.repeat(32),
        nostrEvent: null,
      },
      jpeg,
    );
    await store.create(
      {
        ...EARLY,
        id: 'z',
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        hasPhoto: true,
        eventId: '22'.repeat(32),
        nostrEvent: { content: 1 },
      },
      jpeg,
    );
    const tiedAt = new Date('2026-08-15T00:00:00.000Z');
    await store.create(
      {
        ...EARLY,
        id: 'q',
        createdAt: tiedAt,
        hasPhoto: true,
        eventId: '33'.repeat(32),
        nostrEvent: { content: '' },
      },
      jpeg,
    );
    await store.create(
      {
        ...EARLY,
        id: 'p',
        createdAt: tiedAt,
        hasPhoto: true,
        eventId: '44'.repeat(32),
        nostrEvent: { content: '' },
      },
      jpeg,
    );
    await store.updatePublishState('n', 'published', 'space');
    await store.updatePublishState('p', 'published', 'space');
    await store.updatePublishState('q', 'published', 'space');
    await store.updatePublishState('z', 'published', 'space');
    expect((await store.listSignedMissingPhoto(10)).map((row) => row.id)).toEqual([
      'n',
      'a',
      'p',
      'q',
      'z',
    ]);
    await store.create(
      {
        ...EARLY,
        id: 'pending-photo',
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        hasPhoto: true,
        eventId: '55'.repeat(32),
        nostrEvent: { content: '' },
      },
      jpeg,
    );
    expect((await store.listSignedMissingPhoto(10)).map((row) => row.id)).not.toContain(
      'pending-photo',
    );
    await store.addSats('z', 21, null);
    expect((await store.listSignedMissingPhoto(10)).map((row) => row.id)).toEqual([
      'n',
      'a',
      'p',
      'q',
    ]);
    await store.resetSignedEvent('z', '22'.repeat(32));
    expect((await store.getById('z'))?.eventId).toBe('22'.repeat(32));
    await store.resetSignedEvent('a', 'ab'.repeat(32));
    expect((await store.getById('a'))?.eventId).toBeNull();
    expect((await store.getById('a'))?.nostrPublishState).toBe('pending');
    await store.updateSignedEvent('a', 'cd'.repeat(32), {
      content: 'http://127.0.0.1:3000/messages/a/photo.jpg',
    });
    expect((await store.listSignedMissingPhoto(10)).map((row) => row.id)).toEqual(['n', 'p', 'q']);
    await store.resetSignedEvent('a', 'ff'.repeat(32));
    expect((await store.getById('a'))?.eventId).toBe('cd'.repeat(32));
  });

  it('listSignedMissingVideo and resetSignedEvent re-queue video posts', async () => {
    const store = new InMemoryMessageStore();
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const video = { contentType: 'video/mp4' as const, bytes: mp4 };
    await store.create(
      { ...EARLY, text: 'clip', hasVideo: true, videoContentType: 'video/mp4' },
      undefined,
      video,
    );
    await store.updateSignedEvent('a', 'ab'.repeat(32), { content: '' });
    await store.updatePublishState('a', 'published', 'space');
    await store.create(
      {
        ...EARLY,
        id: 'n',
        createdAt: new Date('2026-07-01T00:00:00.000Z'),
        hasVideo: true,
        videoContentType: 'video/mp4',
        eventId: '11'.repeat(32),
        nostrEvent: null,
      },
      undefined,
      video,
    );
    await store.create(
      {
        ...EARLY,
        id: 'z',
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        hasVideo: true,
        videoContentType: 'video/mp4',
        eventId: '22'.repeat(32),
        nostrEvent: { content: 1 },
      },
      undefined,
      video,
    );
    const tiedAt = new Date('2026-08-15T00:00:00.000Z');
    await store.create(
      {
        ...EARLY,
        id: 'q',
        createdAt: tiedAt,
        hasVideo: true,
        videoContentType: 'video/mp4',
        eventId: '33'.repeat(32),
        nostrEvent: { content: '' },
      },
      undefined,
      video,
    );
    await store.create(
      {
        ...EARLY,
        id: 'p',
        createdAt: tiedAt,
        hasVideo: true,
        videoContentType: 'video/mp4',
        eventId: '44'.repeat(32),
        nostrEvent: { content: '' },
      },
      undefined,
      video,
    );
    await store.updatePublishState('n', 'published', 'space');
    await store.updatePublishState('p', 'published', 'space');
    await store.updatePublishState('q', 'published', 'space');
    await store.updatePublishState('z', 'published', 'space');
    expect((await store.listSignedMissingVideo(10)).map((row) => row.id)).toEqual([
      'n',
      'a',
      'p',
      'q',
      'z',
    ]);
    await store.create(
      {
        ...EARLY,
        id: 'pending-video',
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        hasVideo: true,
        videoContentType: 'video/mp4',
        eventId: '55'.repeat(32),
        nostrEvent: { content: '' },
      },
      undefined,
      video,
    );
    expect((await store.listSignedMissingVideo(10)).map((row) => row.id)).not.toContain(
      'pending-video',
    );
    await store.addSats('z', 21, null);
    expect((await store.listSignedMissingVideo(10)).map((row) => row.id)).toEqual([
      'n',
      'a',
      'p',
      'q',
    ]);
    await store.resetSignedEvent('z', '22'.repeat(32));
    expect((await store.getById('z'))?.eventId).toBe('22'.repeat(32));
    await store.resetSignedEvent('a', 'ab'.repeat(32));
    expect((await store.getById('a'))?.eventId).toBeNull();
    expect((await store.getById('a'))?.nostrPublishState).toBe('pending');
    await store.updateSignedEvent('a', 'cd'.repeat(32), {
      content: 'http://127.0.0.1:3000/messages/a/video.mp4',
    });
    expect((await store.listSignedMissingVideo(10)).map((row) => row.id)).toEqual(['n', 'p', 'q']);
    await store.resetSignedEvent('a', 'ff'.repeat(32));
    expect((await store.getById('a'))?.eventId).toBe('cd'.repeat(32));
  });

  it('does not re-queue a published video poster as a missing photo', async () => {
    const store = new InMemoryMessageStore();
    const jpeg: ForumPhoto = {
      contentType: 'image/jpeg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    };
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await store.create(
      { ...EARLY, id: 'clip', text: 'clip', hasPhoto: true, hasVideo: true },
      jpeg,
      { contentType: 'video/mp4', bytes: mp4 },
    );
    await store.updateSignedEvent('clip', 'ab'.repeat(32), {
      content: 'clip\nhttp://127.0.0.1:3000/messages/clip/video.mp4',
    });
    await store.updatePublishState('clip', 'published', 'space');
    expect((await store.listSignedMissingPhoto(10)).map((row) => row.id)).not.toContain('clip');
    expect((await store.listSignedMissingVideo(10)).map((row) => row.id)).not.toContain('clip');
  });

  it('listSignedMissingPhoto skips replies', async () => {
    const store = new InMemoryMessageStore();
    const jpeg: ForumPhoto = {
      contentType: 'image/jpeg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    };
    await store.create(EARLY);
    await store.create({ ...EARLY, id: 'reply', parentId: 'a', text: '' }, jpeg);
    await store.updateSignedEvent('reply', '99'.repeat(32), { content: 'no url' });
    await store.updatePublishState('reply', 'published', 'space');
    expect((await store.listSignedMissingPhoto(10)).map((row) => row.id)).not.toContain('reply');
  });

  it('listSignedMissingVideo skips replies', async () => {
    const store = new InMemoryMessageStore();
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await store.create(EARLY);
    await store.create(
      { ...EARLY, id: 'reply', parentId: 'a', text: 'clip', hasPhoto: false },
      undefined,
      { contentType: 'video/mp4', bytes: mp4 },
    );
    await store.updateSignedEvent('reply', '99'.repeat(32), { content: 'no url' });
    await store.updatePublishState('reply', 'published', 'space');
    expect((await store.listSignedMissingVideo(10)).map((row) => row.id)).not.toContain('reply');
  });

  it('clearSignedEvent is a no-op when the note already has replies', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      eventId: 'aa'.repeat(32),
      nostrEvent: { content: 'parent' },
      nostrPublishState: 'pending',
    });
    await store.create({
      ...EARLY,
      id: 'child',
      parentId: 'a',
      eventId: 'bb'.repeat(32),
      text: 'child',
    });
    await store.clearSignedEvent('a', 'aa'.repeat(32));
    const again = await store.getById('a');
    expect(again?.eventId).toBe('aa'.repeat(32));
  });

  it('resetSignedEvent is a no-op when the note already has replies', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      eventId: 'aa'.repeat(32),
      nostrEvent: { content: 'parent' },
    });
    await store.updatePublishState('a', 'published', 'space');
    await store.create({
      ...EARLY,
      id: 'child',
      parentId: 'a',
      eventId: 'bb'.repeat(32),
      text: 'child',
    });
    await store.resetSignedEvent('a', 'aa'.repeat(32));
    const again = await store.getById('a');
    expect(again?.eventId).toBe('aa'.repeat(32));
    expect(again?.nostrPublishState).toBe('published');
  });

  it('listSignedMissingHashtags skips parents that already have replies', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      eventId: 'aa'.repeat(32),
      nostrEvent: { content: 'parent without tags' },
    });
    await store.updatePublishState('a', 'published', 'space');
    await store.create({
      ...EARLY,
      id: 'child',
      parentId: 'a',
      eventId: 'bb'.repeat(32),
      text: 'child',
    });
    expect((await store.listSignedMissingHashtags(10)).map((row) => row.id)).not.toContain('a');
  });

  it('listSignedMissingHashtags skips replies', async () => {
    const store = new InMemoryMessageStore();
    await store.create(EARLY);
    await store.create({
      ...EARLY,
      id: 'reply',
      parentId: 'a',
      eventId: '99'.repeat(32),
      nostrEvent: { content: 'child without tags' },
    });
    await store.updatePublishState('reply', 'published', 'space');
    expect((await store.listSignedMissingHashtags(10)).map((row) => row.id)).not.toContain('reply');
  });

  it('listSignedMissingHashtags finds unpaid notes missing Damus hashtags', async () => {
    const store = new InMemoryMessageStore();
    const jpeg: ForumPhoto = {
      contentType: 'image/jpeg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    };
    await store.create({ ...EARLY, text: 'ohne foto funktioniert es' });
    await store.updateSignedEvent('a', 'ab'.repeat(32), {
      content: 'ohne foto funktioniert es',
    });
    await store.updatePublishState('a', 'published', 'space');
    await store.create({
      ...EARLY,
      id: 'n',
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
      eventId: '11'.repeat(32),
      nostrEvent: null,
    });
    await store.updatePublishState('n', 'published', 'space');
    await store.create({
      ...EARLY,
      id: 'z',
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
      eventId: '22'.repeat(32),
      nostrEvent: { content: 1 },
    });
    await store.updatePublishState('z', 'published', 'space');
    const tiedAt = new Date('2026-08-15T00:00:00.000Z');
    await store.create({
      ...EARLY,
      id: 'q',
      text: 'only bitcoin',
      createdAt: tiedAt,
      eventId: '33'.repeat(32),
      nostrEvent: { content: 'only bitcoin\n\n#bitcoin' },
    });
    await store.updatePublishState('q', 'published', 'space');
    await store.create({
      ...EARLY,
      id: 'p',
      text: 'only 21gifts',
      createdAt: tiedAt,
      eventId: '44'.repeat(32),
      nostrEvent: { content: 'only 21gifts\n\n#21gifts' },
    });
    await store.updatePublishState('p', 'published', 'space');
    await store.create(
      {
        ...EARLY,
        id: 'c',
        text: 'complete',
        createdAt: new Date('2026-08-20T00:00:00.000Z'),
        hasPhoto: true,
        eventId: '55'.repeat(32),
        nostrEvent: {
          content: 'complete\nhttp://127.0.0.1:3000/messages/c/photo\n\n#bitcoin #21gifts',
        },
      },
      jpeg,
    );
    await store.create({
      ...EARLY,
      id: 'pend',
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      eventId: '66'.repeat(32),
      nostrEvent: { content: 'pending without hashtags' },
    });
    await store.create({
      ...EARLY,
      id: 'prefix',
      createdAt: new Date('2026-08-16T00:00:00.000Z'),
      eventId: '77'.repeat(32),
      nostrEvent: { content: 'hello #bitcoiners' },
    });
    await store.updatePublishState('prefix', 'published', 'space');
    expect((await store.listSignedMissingHashtags(10)).map((row) => row.id)).toEqual([
      'n',
      'a',
      'p',
      'q',
      'prefix',
      'z',
    ]);
    expect((await store.listSignedMissingHashtags(2)).map((row) => row.id)).toEqual(['n', 'a']);
    await store.addSats('z', 21, null);
    expect((await store.listSignedMissingHashtags(10)).map((row) => row.id)).toEqual([
      'n',
      'a',
      'p',
      'q',
      'prefix',
    ]);
    await store.resetSignedEvent('a', 'ab'.repeat(32));
    expect((await store.getById('a'))?.eventId).toBeNull();
    expect((await store.getById('a'))?.nostrPublishState).toBe('pending');
    await store.updateSignedEvent('a', 'cd'.repeat(32), {
      content: 'ohne foto funktioniert es\n\n#bitcoin #21gifts',
    });
    expect((await store.listSignedMissingHashtags(10)).map((row) => row.id)).toEqual([
      'n',
      'p',
      'q',
      'prefix',
    ]);
  });

  it('listSignedMissingHashtags lists notes missing an extra location hashtag', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      text: 'x',
      eventId: 'ab'.repeat(32),
      nostrEvent: { content: 'x\n\n#bitcoin #21gifts' },
    });
    await store.updatePublishState('a', 'published', 'space');
    await store.create({
      ...EARLY,
      id: 'damus',
      accountId: null,
      text: 'x',
      eventId: 'cc'.repeat(32),
      nostrEvent: { content: 'x\n\n#bitcoin #21gifts' },
    });
    await store.updatePublishState('damus', 'published', 'space');
    expect((await store.listSignedMissingHashtags(10)).map((row) => row.id)).not.toContain('a');
    expect(
      (await store.listSignedMissingHashtags(10, new Map([['acc', ['Berlin']]]))).map(
        (row) => row.id,
      ),
    ).toEqual(['a']);
    await store.updateSignedEvent('a', 'ab'.repeat(32), {
      content: 'x\n\n#bitcoin #21gifts #Berlin',
    });
    expect(
      (await store.listSignedMissingHashtags(10, new Map([['acc', ['Berlin']]]))).map(
        (row) => row.id,
      ),
    ).not.toContain('a');
  });

  it('listSignedMissingHashtags applies excludeIds before the limit', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'profile',
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
      text: 'x',
      eventId: 'aa'.repeat(32),
      nostrEvent: { content: 'x\n\n#bitcoin #21gifts' },
    });
    await store.updatePublishState('profile', 'published', 'space');
    await store.create({
      ...EARLY,
      text: 'x',
      eventId: 'ab'.repeat(32),
      nostrEvent: { content: 'x\n\n#bitcoin #21gifts' },
    });
    await store.updatePublishState('a', 'published', 'space');
    expect(
      (await store.listSignedMissingHashtags(10, new Map([['acc', ['Berlin']]]))).map(
        (row) => row.id,
      ),
    ).toEqual(['profile', 'a']);
    expect(
      (
        await store.listSignedMissingHashtags(
          1,
          new Map([['acc', ['Berlin']]]),
          new Set(['profile']),
        )
      ).map((row) => row.id),
    ).toEqual(['a']);
  });

  it('listPendingSigned skips pending rows that already have t=bitcoin', async () => {
    const store = new InMemoryMessageStore();
    await store.create(LATE);
    await store.create(EARLY);
    await store.create(TIE_HIGH);
    await store.create(TIE_LOW);
    await store.updateSignedEvent('b', '11'.repeat(32), {
      tags: [
        ['t', 'bitcoin'],
        ['t', '21gifts'],
      ],
    });
    await store.updateSignedEvent('a', '22'.repeat(32), {
      tags: [['t', '21gifts']],
    });
    await store.updateSignedEvent('z', '33'.repeat(32), {
      tags: [['t', '21gifts']],
    });
    await store.updateSignedEvent('m', '44'.repeat(32), {
      tags: [['t', '21gifts']],
    });
    expect((await store.listPendingSigned(10)).map((row) => row.id)).toEqual(['a', 'm', 'z']);
  });

  it('create with photo lists hasPhoto true without exposing bytes', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.create({ ...EARLY, text: '' }, JPEG);
    expect(created.hasPhoto).toBe(true);
    const listed = await store.listLatest(10);
    expect(listed[0]?.hasPhoto).toBe(true);
    expect(listed[0]).not.toHaveProperty('bytes');
    expect(listed[0]).not.toHaveProperty('photo');
    const photo = await store.getPhoto('a');
    expect(photo).toEqual(JPEG);
    if (photo !== null) {
      photo.bytes[0] = 0;
    }
    const again = await store.getPhoto('a');
    expect(again?.bytes[0]).toBe(0xff);
  });

  it('create with two stills keeps capture times on photo 0 and extra index 1', async () => {
    const store = new InMemoryMessageStore();
    const photo = { ...JPEG, takenAt: '2025-06-07T08:09:10+02:00' };
    const extra = { ...JPEG2, takenAt: '2025-06-07T08:09:11' };
    const created = await store.create({ ...EARLY, text: '' }, photo, undefined, [extra]);
    expect(created.photoCount).toBe(2);
    expect(created.hasPhoto).toBe(true);
    expect(created.photoTakenAts).toEqual([photo.takenAt, extra.takenAt]);
    expect(await store.getPhoto('a')).toEqual(photo);
    expect(await store.getExtraPhoto('a', 1)).toEqual(extra);
    expect(await store.getExtraPhoto('a', 0)).toBeNull();
    expect(await store.getExtraPhoto('a', 10)).toBeNull();
    const listed = await store.listExtraPhotos('a');
    expect(listed).toEqual([extra]);
    expect(await store.listExtraPhotoMeta(10)).toEqual([
      {
        messageId: 'a',
        idx: 1,
        photoContentType: 'image/jpeg',
        bytes: extra.bytes.byteLength,
        photoTakenAt: extra.takenAt,
      },
    ]);
    listed[0]!.bytes[0] = 0;
    expect((await store.getExtraPhoto('a', 1))?.bytes[0]).toBe(0xff);
  });

  it('listFeed includes photoCount from extra stills', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'feed-stills', text: '' }, JPEG, undefined, [JPEG2]);
    const listed = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: new Set(),
    });
    const row = listed.find((item) => item.id === 'feed-stills');
    expect(row?.photoCount).toBe(2);
    expect(row?.hasPhoto).toBe(true);
  });

  it('deleteById clears extra stills', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, text: '' }, JPEG, undefined, [JPEG2]);
    expect(await store.deleteById('a')).toBe(true);
    expect(await store.getExtraPhoto('a', 1)).toBeNull();
    expect(await store.listExtraPhotos('a')).toEqual([]);
  });

  it('throws when extras are set without photo 0', async () => {
    const store = new InMemoryMessageStore();
    await expect(
      store.create({ ...EARLY, id: 'no-zero', text: '' }, undefined, undefined, [JPEG2]),
    ).rejects.toThrow('extra photos require photo 0');
  });

  it('ignores extras when a video is set', async () => {
    const store = new InMemoryMessageStore();
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const created = await store.create(
      { ...EARLY, id: 'clip-x', text: 'clip' },
      JPEG,
      { contentType: 'video/mp4', bytes: mp4 },
      [JPEG2],
    );
    expect(created.hasPhoto).toBe(true);
    expect(created.photoCount).toBe(1);
    expect(await store.listExtraPhotos('clip-x')).toEqual([]);
  });

  it('create with text and photo keeps both', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.create({ ...EARLY, hasPhoto: true }, JPEG);
    expect(created.text).toBe('first');
    expect(created.hasPhoto).toBe(true);
    expect((await store.listLatest(10))[0]).toMatchObject({
      id: 'a',
      text: 'first',
      hasPhoto: true,
    });
    expect(await store.getPhoto('a')).toEqual(JPEG);
  });

  it('getPhoto returns null for an unknown id', async () => {
    expect(await new InMemoryMessageStore().getPhoto('missing')).toBeNull();
  });

  it('recordInvoiceAttempt lists newest-first and copies rows', async () => {
    const store = new InMemoryMessageStore();
    const early: MessageInvoiceAttempt = {
      id: 'inv-a',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: 'bb'.repeat(32),
      isNip57Invoice: true,
      lnurlResponse: { pr: 'lnbc1', status: 'OK' },
    };
    const late: MessageInvoiceAttempt = {
      ...early,
      id: 'inv-b',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
      result: 'noZap',
      httpStatus: 400,
      pr: null,
      isNip57Invoice: false,
      lnurlResponse: null,
    };
    const tieHigh: MessageInvoiceAttempt = {
      ...early,
      id: 'inv-z',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
      result: 'unreachable',
      lnurlResponse: { error: 'down' },
    };
    await store.recordInvoiceAttempt(early);
    await store.recordInvoiceAttempt(late);
    await store.recordInvoiceAttempt(tieHigh);
    const listed = await store.listInvoiceAttempts(2);
    expect(listed.map((row) => row.id)).toEqual(['inv-z', 'inv-b']);
    expect(listed[0]?.heart).toBe(false);
    if (listed[0] !== undefined) {
      listed[0].result = 'bad_body';
      listed[0].zapRequest = { mutated: true };
      if (listed[0].lnurlResponse !== null) {
        listed[0].lnurlResponse['mutated'] = true;
      }
    }
    const again = await store.listInvoiceAttempts(10);
    expect(again.map((row) => row.id)).toEqual(['inv-z', 'inv-b', 'inv-a']);
    expect(again[0]?.result).toBe('unreachable');
    expect(again[0]?.zapRequest).toEqual({ kind: 9734 });
    expect(again[0]?.lnurlResponse).toEqual({ error: 'down' });
    expect(again[2]?.lnurlResponse).toEqual({ pr: 'lnbc1', status: 'OK' });
  });

  it('listRecentOkInvoiceAttempts filters ok+since, sorts, limits, and copies', async () => {
    const store = new InMemoryMessageStore();
    const since = new Date('2026-08-02T00:00:00.000Z');
    const base: MessageInvoiceAttempt = {
      id: 'inv-base',
      createdAt: since,
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: 'bb'.repeat(32),
      isNip57Invoice: true,
      lnurlResponse: { pr: 'lnbc1', status: 'OK' },
    };
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-nozap',
      result: 'noZap',
      httpStatus: 400,
      pr: null,
      isNip57Invoice: false,
      lnurlResponse: null,
      createdAt: new Date('2026-08-03T00:00:00.000Z'),
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-before',
      createdAt: new Date('2026-08-01T23:59:59.999Z'),
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-boundary-a',
      createdAt: since,
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-boundary-z',
      createdAt: since,
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-newer',
      createdAt: new Date('2026-08-03T00:00:00.000Z'),
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-mid',
      createdAt: new Date('2026-08-02T12:00:00.000Z'),
    });
    const listed = await store.listRecentOkInvoiceAttempts(since, 3);
    expect(listed.map((row) => row.id)).toEqual(['inv-newer', 'inv-mid', 'inv-boundary-z']);
    expect(listed.every((row) => row.result === 'ok')).toBe(true);
    if (listed[0] !== undefined) {
      listed[0].result = 'bad_body';
      listed[0].zapRequest = { mutated: true };
      if (listed[0].lnurlResponse !== null) {
        listed[0].lnurlResponse['mutated'] = true;
      }
    }
    const again = await store.listRecentOkInvoiceAttempts(since, 10);
    expect(again.map((row) => row.id)).toEqual([
      'inv-newer',
      'inv-mid',
      'inv-boundary-z',
      'inv-boundary-a',
    ]);
    expect(again[0]?.result).toBe('ok');
    expect(again[0]?.zapRequest).toEqual({ kind: 9734 });
    expect(again[0]?.lnurlResponse).toEqual({ pr: 'lnbc1', status: 'OK' });
  });

  it('recordZapIngest lists newest-first and copies rows', async () => {
    const store = new InMemoryMessageStore();
    const early: ZapIngestRow = {
      id: 'zi-a',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      receiptId: 'r1',
      noteEventId: 'ee'.repeat(32),
      messageId: 'm1',
      outcome: 'rejected',
      reason: 'sig',
      amountSats: null,
      receiptPubkey: 'aa'.repeat(32),
      receipt: { id: 'r1', kind: 9735 },
    };
    const late: ZapIngestRow = {
      ...early,
      id: 'zi-b',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receipt: { id: 'r2', kind: 9735 },
    };
    const tieHigh: ZapIngestRow = {
      ...late,
      id: 'zi-z',
      receipt: { id: 'r3', kind: 9735 },
    };
    await store.recordZapIngest(early);
    await store.recordZapIngest(late);
    await store.recordZapIngest(tieHigh);
    const listed = await store.listZapIngests(1);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe('zi-z');
    if (listed[0] !== undefined) {
      listed[0].outcome = 'rejected';
      listed[0].receipt['mutated'] = true;
    }
    const again = await store.listZapIngests(10);
    expect(again.map((row) => row.id)).toEqual(['zi-z', 'zi-b', 'zi-a']);
    expect(again[0]?.outcome).toBe('indexed');
    expect(again[0]?.receipt).toEqual({ id: 'r3', kind: 9735 });
  });

  it('listInvoiceAttemptsForPayer filters the payer and returns every matching row', async () => {
    const store = new InMemoryMessageStore();
    const base: MessageInvoiceAttempt = {
      id: 'inv-a',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(base);
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-b',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-c',
      createdAt: new Date('2026-08-03T00:00:00.000Z'),
    });
    await store.recordInvoiceAttempt({ ...base, id: 'inv-other', payerAccountId: 'other' });
    const listed = await store.listInvoiceAttemptsForPayer('payer');
    expect(listed.map((row) => row.id)).toEqual(['inv-c', 'inv-b', 'inv-a']);
    expect(listed).toHaveLength(3);
  });

  it('listInvoiceAttemptsForPayer ties on createdAt are ordered by id desc', async () => {
    const store = new InMemoryMessageStore();
    const at = new Date('2026-08-01T00:00:00.000Z');
    const base: MessageInvoiceAttempt = {
      id: 'inv-a',
      createdAt: at,
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt({ ...base, id: 'inv-a' });
    await store.recordInvoiceAttempt({ ...base, id: 'inv-b' });
    const listed = await store.listInvoiceAttemptsForPayer('payer');
    expect(listed.map((row) => row.id)).toEqual(['inv-b', 'inv-a']);
  });

  it('listIndexedZapIngests returns indexed rows only, uncapped', async () => {
    const store = new InMemoryMessageStore();
    const base: ZapIngestRow = {
      id: 'zi-a',
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      receiptId: 'r1',
      noteEventId: 'ee'.repeat(32),
      messageId: 'm1',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'aa'.repeat(32),
      receipt: { id: 'r1' },
    };
    await store.recordZapIngest(base);
    await store.recordZapIngest({
      ...base,
      id: 'zi-b',
      createdAt: new Date('2026-08-02T00:00:00.000Z'),
      receiptId: 'r2',
    });
    await store.recordZapIngest({
      ...base,
      id: 'zi-rej',
      outcome: 'rejected',
      reason: 'sig',
      receiptId: 'r3',
    });
    const listed = await store.listIndexedZapIngests();
    expect(listed.map((row) => row.id)).toEqual(['zi-b', 'zi-a']);
    expect(listed.every((row) => row.outcome === 'indexed')).toBe(true);
  });

  it('listIndexedZapIngests ties on createdAt are ordered by id desc', async () => {
    const store = new InMemoryMessageStore();
    const at = new Date('2026-08-01T00:00:00.000Z');
    const base: ZapIngestRow = {
      id: 'zi-a',
      createdAt: at,
      receiptId: 'r1',
      noteEventId: 'ee'.repeat(32),
      messageId: 'm1',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'aa'.repeat(32),
      receipt: { id: 'r1' },
    };
    await store.recordZapIngest({ ...base, id: 'zi-a', receiptId: 'r1' });
    await store.recordZapIngest({ ...base, id: 'zi-b', receiptId: 'r2' });
    const listed = await store.listIndexedZapIngests();
    expect(listed.map((row) => row.id)).toEqual(['zi-b', 'zi-a']);
  });

  it('listAuthoredMessages includes hidden rows, excludes other accounts, and has no cap', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'live' });
    await store.create({ ...LATE, id: 'hidden' });
    await store.create({ ...TIE_HIGH, id: 'other', accountId: 'other' });
    await store.create({ ...EARLY, id: 'reply', parentId: 'live', text: 'child' });
    expect(await store.markDeleted('hidden', new Date('2026-09-01T00:00:00.000Z'), 'staff')).toBe(
      true,
    );
    const listed = await store.listAuthoredMessages('acc');
    expect(listed.map((row) => row.id)).toEqual(['hidden', 'reply', 'live']);
    expect(listed.find((row) => row.id === 'hidden')?.deletedAt).not.toBeNull();
    expect(listed.some((row) => row.accountId === 'other')).toBe(false);
  });

  it('listFundedCredits keeps funded live credits and returns copies', async () => {
    const fundedAt = new Date('2026-11-20T00:00:00.000Z');
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'external',
        accountId: null,
        goalSats: 21,
        goalRepayable: true,
        goalTermDays: 2,
        goalFundedAt: fundedAt,
      },
    ]);
    await store.create({ ...EARLY, id: 'plain' });
    await store.create({ ...EARLY, id: 'parent' });
    await store.create({
      ...EARLY,
      id: 'reply',
      parentId: 'parent',
      text: 'child',
      goalRepayable: true,
      goalTermDays: 2,
      goalFundedAt: fundedAt,
      goalSats: 21,
    });
    await store.create({
      ...EARLY,
      id: 'no-term',
      goalRepayable: true,
      goalSats: 21,
      goalFundedAt: fundedAt,
    });
    await store.create({
      ...EARLY,
      id: 'unfunded',
      goalRepayable: true,
      goalTermDays: 2,
      goalSats: 21,
    });
    await store.create({
      ...EARLY,
      id: 'open',
      text: 'ask',
      goalRepayable: true,
      goalTermDays: 3,
      goalFundedAt: fundedAt,
      goalSats: 21,
    });
    await store.create({
      ...EARLY,
      id: 'hidden',
      goalRepayable: true,
      goalTermDays: 2,
      goalFundedAt: fundedAt,
      goalSats: 21,
    });
    expect(await store.markDeleted('hidden', new Date('2026-09-01T00:00:00.000Z'), 'staff')).toBe(
      true,
    );
    const listed = await store.listFundedCredits();
    expect(listed.map((row) => row.id)).toEqual(['open']);
    expect(listed[0]?.goalTermDays).toBe(3);
    expect(listed[0]?.goalFundedAt).toEqual(fundedAt);
    const copy = listed[0] as MessageRow;
    copy.text = 'changed';
    expect((await store.getById('open'))?.text).toBe('ask');
  });

  it('heartStats skips a claimed heart whose message id is not requested', async () => {
    const store = new InMemoryMessageStore();
    const paymentHash = '44'.repeat(32);
    await store.claimZapPayment(
      paymentHash,
      'receipt-heart-note-a',
      new Date('2026-08-28T12:00:00.000Z'),
    );
    await store.recordInvoiceAttempt({
      id: 'inv-heart-note-a',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      messageId: 'note-a',
      payerAccountId: 'payer',
      authorAccountId: 'a',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: { content: 'hi' },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc21',
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    expect(await store.heartStats(['note-b'], null)).toEqual(new Map());
  });

  it('heartSenders keeps paid hearts on one message newest first with exact amounts', async () => {
    const store = new InMemoryMessageStore();
    for (const [id, messageId, amountSats, paymentHash, createdAt, fiat] of [
      [
        'old',
        'note-a',
        21,
        'aa'.repeat(32),
        new Date('2026-08-28T12:00:00.000Z'),
        {
          fiatPinned: true,
          amountUsd: '0.02',
          amountChf: '0.02',
          amountEur: '0.02',
          amountPhp: '1.25',
        },
      ],
      [
        'new',
        'note-a',
        1,
        'bb'.repeat(32),
        new Date('2026-08-28T12:00:01.000Z'),
        { fiatPinned: true, amountUsd: null, amountChf: null, amountEur: null, amountPhp: null },
      ],
      ['other-note', 'note-b', 2, 'cc'.repeat(32), new Date('2026-08-28T12:00:02.000Z'), {}],
    ] as const) {
      await store.recordInvoiceAttempt({
        id,
        createdAt,
        messageId,
        payerAccountId: 'payer',
        authorAccountId: 'a',
        amountSats,
        lightningAddress: null,
        zapRequest: null,
        result: 'ok',
        httpStatus: 200,
        pr: null,
        paymentHash,
        description: null,
        descriptionHash: null,
        isNip57Invoice: false,
        lnurlResponse: null,
        ...fiat,
        heart: true,
      });
      await store.claimZapPayment(paymentHash, `receipt-${id}`, createdAt);
    }
    expect(await store.heartSenders('note-a')).toEqual([
      {
        accountId: 'payer',
        name: null,
        sats: 1,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        createdAt: new Date('2026-08-28T12:00:01.000Z'),
      },
      {
        accountId: 'payer',
        name: null,
        sats: 21,
        amountUsd: '0.02',
        amountChf: '0.02',
        amountEur: '0.02',
        amountPhp: '1.25',
        createdAt: new Date('2026-08-28T12:00:00.000Z'),
      },
    ]);
    expect(await store.heartSenders('note-empty')).toEqual([]);
  });

  it('heartSenders returns no fiat for a heart whose amounts were never pinned', async () => {
    const store = new InMemoryMessageStore();
    const paymentHash = 'dd'.repeat(32);
    const at = new Date('2026-08-28T12:00:00.000Z');
    await store.recordInvoiceAttempt({
      id: 'inv-unpinned',
      createdAt: at,
      messageId: 'note-a',
      payerAccountId: 'payer',
      authorAccountId: 'a',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: null,
      paymentHash,
      description: null,
      descriptionHash: null,
      isNip57Invoice: false,
      lnurlResponse: null,
      fiatPinned: false,
      amountUsd: '5.00',
      amountChf: '4.00',
      amountEur: '4.50',
      amountPhp: '999999.00',
      heart: true,
    });
    await store.claimZapPayment(paymentHash, 'receipt-unpinned', at);
    expect(await store.heartSenders('note-a')).toEqual([
      {
        accountId: 'payer',
        name: null,
        sats: 1,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        createdAt: at,
      },
    ]);
  });

  it('heartSenders filters unpaid, non-heart, and foreign rows and breaks ties by id desc', async () => {
    const store = new InMemoryMessageStore();
    const paidHash = 'aa'.repeat(32);
    const unpaidHash = 'bb'.repeat(32);
    const at = new Date('2026-08-28T12:00:00.000Z');
    const base = {
      createdAt: at,
      messageId: 'note-a',
      payerAccountId: 'payer',
      authorAccountId: 'a',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok' as const,
      httpStatus: 200,
      pr: null,
      description: null,
      descriptionHash: null,
      isNip57Invoice: false,
      lnurlResponse: null,
      heart: true,
    };
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-a',
      paymentHash: paidHash,
      amountSats: 21,
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-b',
      paymentHash: paidHash,
      amountSats: 22,
    });
    await store.recordInvoiceAttempt({ ...base, id: 'inv-unpaid', paymentHash: unpaidHash });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-gift',
      paymentHash: paidHash,
      heart: false,
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-failed',
      paymentHash: paidHash,
      result: 'bad_body',
    });
    await store.recordInvoiceAttempt({
      ...base,
      id: 'inv-null-hash',
      paymentHash: null,
    });
    await store.claimZapPayment(paidHash, 'receipt-paid', at);
    expect(await store.heartSenders('note-a')).toEqual([
      {
        accountId: 'payer',
        name: null,
        sats: 22,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        createdAt: at,
      },
      {
        accountId: 'payer',
        name: null,
        sats: 21,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        createdAt: at,
      },
    ]);
  });

  describe('shop pair on setPlace and updateText', () => {
    const COMPLETE = {
      lat: 47.3,
      lng: 8.5,
      label: 'Stall',
      address: {
        street: 'Bahnhofstrasse',
        houseNumber: '1',
        postalCode: '8001',
        city: 'Zürich',
        country: 'CH',
      },
    };
    const OTHER = {
      lat: 46.2,
      lng: 7.2,
      label: 'Kiosk',
      address: {
        street: 'Seestrasse',
        houseNumber: '9',
        postalCode: '6003',
        city: 'Luzern',
        country: 'CH',
      },
    };

    function pairStore(): InMemoryMessageStore {
      return new InMemoryMessageStore([{ ...EARLY, id: 'pair', text: 'hi', place: COMPLETE }]);
    }

    it('returns shopTextProblem when another complete pin is set on the text hi', async () => {
      const store = pairStore();
      const rejected = await store.setPlace('pair', OTHER, {
        id: 'e-place',
        messageId: 'pair',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'place',
        before: COMPLETE,
        after: OTHER,
      });
      expect(rejected).toBe(shopTextProblem('hi', OTHER));
      expect((await store.getById('pair'))?.place).toEqual(COMPLETE);
      expect(await store.listEdits('pair')).toEqual([]);
    });

    it('returns the same shopTextProblem from updateText hi and writes no history', async () => {
      const store = pairStore();
      const rejected = await store.updateText('pair', 'hi', {
        id: 'e-text',
        messageId: 'pair',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'text',
        before: 'hi',
        after: 'hi',
      });
      expect(rejected).toBe(shopTextProblem('hi', COMPLETE));
      expect((await store.getById('pair'))?.text).toBe('hi');
      expect(await store.listEdits('pair')).toEqual([]);
    });

    it('clears the pin when setPlace is null', async () => {
      const store = pairStore();
      expect(await store.setPlace('pair', null)).toBe(true);
      expect((await store.getById('pair'))?.place).toBeNull();
    });

    it('stores an incomplete pin on the text hi', async () => {
      const store = pairStore();
      const incomplete = { lat: 47.3, lng: 8.5, label: 'Stall', address: null };
      expect(await store.setPlace('pair', incomplete)).toBe(true);
      expect((await store.getById('pair'))?.place).toEqual(incomplete);
    });

    it('returns the row when a short text is written and the note has no pin', async () => {
      const store = new InMemoryMessageStore([
        { ...EARLY, id: 'open', text: 'hello', place: null },
      ]);
      const updated = await store.updateText('open', 'hi');
      if (typeof updated !== 'object' || updated === null) {
        throw new Error('expected a message row');
      }
      expect(updated.text).toBe('hi');
      expect((await store.getById('open'))?.text).toBe('hi');
    });

    it('does not write place, text, or shop account on a hidden row', async () => {
      const account = { id: 'till', username: 'ada', name: 'Ada' };
      const store = new InMemoryMessageStore([
        {
          ...EARLY,
          id: 'hidden',
          text: 'hi',
          place: COMPLETE,
          shopAccount: account,
          deletedAt: new Date('2026-09-01T00:00:00.000Z'),
          deletedBy: 'staff',
        },
      ]);
      expect(await store.setPlace('hidden', OTHER)).toBe(false);
      expect(await store.updateText('hidden', 'Fresh coffee roasted here every morning.')).toBe(
        undefined,
      );
      expect(await store.setShopAccount('hidden', null)).toBe(false);
      const row = await store.getById('hidden');
      expect(row?.text).toBe('hi');
      expect(row?.place).toEqual(COMPLETE);
      expect(row?.shopAccount).toEqual(account);
    });
  });
});

describe('PostgresMessageStore', () => {
  it('stores mention json on create and maps it back', async () => {
    const sql = new MockSql();
    const created = await new PostgresMessageStore(sql).create({
      id: 'm-mark',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi @bob',
      createdAt: new Date(0),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      mentions: [{ accountId: 'bob', username: 'bob' }],
    });
    expect(created.mentions).toEqual([{ accountId: 'bob', username: 'bob' }]);
    expect(sql.executes[0]?.text).toMatch(/mentions/);
    expect(sql.executes[0]?.params[71]).toBe(
      JSON.stringify([{ accountId: 'bob', username: 'bob' }]),
    );
    sql.nextRows = [
      {
        id: 'm-mark',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi @bob',
        created_at: new Date(0),
        has_photo: false,
        mentions: 'not-json',
      },
    ];
    expect((await new PostgresMessageStore(sql).getById('m-mark'))?.mentions).toBeUndefined();
    sql.nextRows = [
      {
        id: 'm-mark',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi @bob',
        created_at: new Date(0),
        has_photo: false,
        mentions: [
          null,
          1,
          'nope',
          { accountId: 2 },
          { username: 'x' },
          { accountId: 'ada', username: 'ada' },
        ],
      },
    ];
    expect((await new PostgresMessageStore(sql).getById('m-mark'))?.mentions).toEqual([
      { accountId: 'ada', username: 'ada' },
    ]);
  });

  it('listDirectChildren selects every child of parent_id including hidden', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    expect(await new PostgresMessageStore(sql).listDirectChildren('parent')).toEqual([]);
    expect(sql.queries[0]?.text).toMatch(/SELECT /);
    expect(sql.queries[0]?.text).toMatch(/FROM message WHERE parent_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at ASC, id ASC/);
    expect(sql.queries[0]?.text).not.toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.params).toEqual(['parent']);
  });

  it('listRecentReplies selects live replies with a non-empty event id newest-first', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    expect(await new PostgresMessageStore(sql).listRecentReplies(200)).toEqual([]);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/event_id IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/event_id <> ''/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT/);
    expect(sql.queries[0]?.params).toEqual([200]);
  });

  it('accountHasLivePost queries live message rows for the account', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.accountHasLivePost('acc', null)).toBe(false);
    expect(sql.queries[0]?.text).toMatch(/FROM message/);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.params).toEqual(['acc', null]);
    sql.nextRows = [{ '?column?': 1 }];
    expect(await store.accountHasLivePost('acc', null)).toBe(true);
    expect(await store.accountHasLivePost('acc', 'prof')).toBe(true);
    expect(sql.queries[2]?.params).toEqual(['acc', 'prof']);
  });

  it('lists extra-photo meta, zap receipts, and zap payments', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [
      {
        message_id: 'm1',
        idx: 1,
        photo_content_type: 'image/png',
        bytes: 3,
        photo_taken_at: '2025-06-07T08:09:10+02:00',
      },
      {
        message_id: 'm2',
        idx: 2,
        photo_content_type: 'image/jpeg',
        bytes: 4,
      },
    ];
    expect(await store.listExtraPhotoMeta(10)).toEqual([
      {
        messageId: 'm1',
        idx: 1,
        photoContentType: 'image/png',
        bytes: 3,
        photoTakenAt: '2025-06-07T08:09:10+02:00',
      },
      {
        messageId: 'm2',
        idx: 2,
        photoContentType: 'image/jpeg',
        bytes: 4,
        photoTakenAt: null,
      },
    ]);
    sql.nextRows = [
      {
        event_id: 'ev',
        message_id: 'm1',
        sats: 21,
        payer_account_id: null,
        payer_pubkey: null,
        zap_request_id: null,
        gift_reply_id: null,
        comment: null,
      },
    ];
    expect(await store.listZapReceipts(10)).toEqual([
      {
        eventId: 'ev',
        messageId: 'm1',
        sats: 21,
        payerAccountId: null,
        payerPubkey: null,
        zapRequestId: null,
        giftReplyId: null,
        comment: '',
      },
    ]);
    expect(sql.queries.at(-1)?.text).toContain('ORDER BY event_id DESC');
    sql.nextRows = [
      {
        payment_hash: 'aa'.repeat(32),
        receipt_event_id: 'ev',
        created_at: '2026-09-01T00:00:00.000Z',
      },
    ];
    expect(await store.listZapPayments(10)).toEqual([
      {
        paymentHash: 'aa'.repeat(32),
        receiptEventId: 'ev',
        createdAt: '2026-09-01T00:00:00.000Z',
      },
    ]);
    sql.nextRows = [
      {
        payment_hash: 'bb'.repeat(32),
        receipt_event_id: 'ev2',
        created_at: new Date('2026-09-02T00:00:00.000Z'),
      },
    ];
    expect((await store.listZapPayments(10))[0]?.createdAt).toBe('2026-09-02T00:00:00.000Z');
  });

  it('accountHasLiveTopLevelPost queries live top-level message rows for the account', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.accountHasLiveTopLevelPost('acc', null)).toBe(false);
    expect(sql.queries[0]?.text).toMatch(/FROM message/);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/\$2::uuid IS NULL OR id <> \$2::uuid/);
    expect(sql.queries[0]?.params).toEqual(['acc', null]);
    sql.nextRows = [{ '?column?': 1 }];
    expect(await store.accountHasLiveTopLevelPost('acc', null)).toBe(true);
    expect(await store.accountHasLiveTopLevelPost('acc', 'prof')).toBe(true);
    expect(sql.queries[2]?.params).toEqual(['acc', 'prof']);
  });

  it('accountHasTopLevelPost queries live and hidden top-level rows for the account', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.accountHasTopLevelPost('acc', null)).toBe(false);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).not.toMatch(/deleted_at/);
    expect(sql.queries[0]?.text).toMatch(/\$2::uuid IS NULL OR id <> \$2::uuid/);
    expect(sql.queries[0]?.params).toEqual(['acc', null]);
    sql.nextRows = [{ '?column?': 1 }];
    expect(await store.accountHasTopLevelPost('acc', 'prof')).toBe(true);
    expect(sql.queries[1]?.params).toEqual(['acc', 'prof']);
  });

  it('createFirstPost inserts a flagged row only when the account has no top-level note', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [{ id: 'a' }];
    const created = await store.createFirstPost(EARLY, 'prof');
    expect(created).toMatchObject({ id: 'a', accountId: 'acc', place: null, photoCount: 0 });
    const insert = sql.queries[0];
    expect(insert?.text).toMatch(/INSERT INTO message/);
    expect(insert?.text).toMatch(/first_post_free/);
    expect(insert?.text).toMatch(/TRUE,\$26\s+WHERE NOT EXISTS/);
    expect(insert?.text).not.toMatch(/deleted_at/);
    expect(insert?.text).toMatch(/\$25::uuid IS NULL OR id <> \$25::uuid/);
    expect(insert?.text).toMatch(/ON CONFLICT DO NOTHING/);
    expect(insert?.params).toEqual([
      'a',
      'acc',
      'Ada',
      'first',
      EARLY.createdAt,
      'pending',
      0,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      '[]',
      'prof',
      null,
    ]);
    sql.nextRows = [];
    expect(await store.createFirstPost(LATE, null)).toBeUndefined();
  });

  it('createFirstPost binds goal, place, shop, and mentions', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [{ id: 'a' }];
    await store.createFirstPost(
      {
        ...EARLY,
        goalSats: 2100,
        goalCurrency: 'USD',
        goalAmount: '10',
        goalAmountUsd: '10.00',
        goalAmountChf: '9.00',
        goalAmountEur: '9.50',
        goalAmountPhp: '560.00',
        goalRepayable: true,
        goalTermDays: 30,
        place: { lat: 1, lng: 2, label: 'Here', address: null },
        shopAccount: { id: 'shop', username: 'luna', name: 'Luna' },
        mentions: [{ accountId: 'bob', username: 'bob' }],
      },
      null,
    );
    expect(sql.queries[0]?.params.slice(10, 25)).toEqual([
      2100,
      1,
      2,
      'Here',
      'USD',
      '10',
      '10.00',
      '9.00',
      '9.50',
      '560.00',
      true,
      30,
      'shop',
      JSON.stringify([{ accountId: 'bob', username: 'bob' }]),
      null,
    ]);
    expect(sql.queries[0]?.params.at(-1)).toBe('10');
  });

  it('createFirstPost rejects a reply or a row without an account', async () => {
    const store = new PostgresMessageStore(new MockSql());
    await expect(store.createFirstPost({ ...EARLY, parentId: 'p' }, null)).rejects.toThrow(
      'first post must be a top-level note of an account',
    );
    await expect(store.createFirstPost({ ...EARLY, accountId: null }, null)).rejects.toThrow(
      'first post must be a top-level note of an account',
    );
  });

  it('accountHasWelcomeGift joins platform Welcome replies to the account notes', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.accountHasWelcomeGift('acc', 'plat')).toBe(false);
    expect(sql.queries[0]?.text).toMatch(/JOIN message parent ON parent\.id = reply\.parent_id/);
    expect(sql.queries[0]?.text).toMatch(/reply\.account_id = \$2/);
    expect(sql.queries[0]?.text).toMatch(/parent\.account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/trim\(reply\.text\) = 'Welcome'/);
    expect(sql.queries[0]?.text).not.toMatch(/deleted_at/);
    expect(sql.queries[0]?.params).toEqual(['acc', 'plat']);
    sql.nextRows = [{ found: 1 }];
    expect(await store.accountHasWelcomeGift('acc', 'plat')).toBe(true);
  });

  it('latestLiveTopLevelMediaId returns the newest live top-level media id', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.latestLiveTopLevelMediaId('acc')).toBeNull();
    expect(sql.queries[0]?.text).toMatch(/SELECT id FROM message/);
    expect(sql.queries[0]?.text).toMatch(/photo IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT 1/);
    expect(sql.queries[0]?.params).toEqual(['acc']);
    sql.nextRows = [{ id: 'photo-1' }];
    expect(await store.latestLiveTopLevelMediaId('acc')).toBe('photo-1');
    sql.nextRows = [{ id: '' }];
    expect(await store.latestLiveTopLevelMediaId('acc')).toBeNull();
    sql.nextRows = [{}];
    expect(await store.latestLiveTopLevelMediaId('acc')).toBeNull();
  });

  it('accountHasLiveTopLevelMediaPost queries live top-level media rows for the account', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.accountHasLiveTopLevelMediaPost('acc', null)).toBe(false);
    expect(sql.queries[0]?.text).toMatch(/FROM message/);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/\$2::uuid IS NULL OR id <> \$2::uuid/);
    expect(sql.queries[0]?.text).toMatch(/photo IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(
      /video_content_type IS NOT NULL AND video_content_type <> ''/,
    );
    expect(sql.queries[0]?.text).toMatch(/message_extra_photo/);
    expect(sql.queries[0]?.params).toEqual(['acc', null]);
    sql.nextRows = [{ '?column?': 1 }];
    expect(await store.accountHasLiveTopLevelMediaPost('acc', null)).toBe(true);
    expect(await store.accountHasLiveTopLevelMediaPost('acc', 'prof')).toBe(true);
    expect(sql.queries[2]?.params).toEqual(['acc', 'prof']);
  });

  it('countByAccount aggregates live posts and replies for the account', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.countByAccount('acc')).toEqual({ postCount: 0, replyCount: 0 });
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/FILTER \(WHERE parent_id IS NULL\)/);
    expect(sql.queries[0]?.text).toMatch(/FILTER \(WHERE parent_id IS NOT NULL\)/);
    expect(sql.queries[0]?.params).toEqual(['acc']);
    sql.nextRows = [{ post_count: '3', reply_count: '12' }];
    expect(await store.countByAccount('acc')).toEqual({ postCount: 3, replyCount: 12 });
  });

  it('countAttributedReplies counts live attributed children for the parent', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.nextRows = [];
    expect(await store.countAttributedReplies('p1')).toBe(0);
    expect(sql.queries[0]?.text).toMatch(/reply_count/);
    expect(sql.queries[0]?.text).toMatch(/nostr_zapper/);
    expect(sql.queries[0]?.params).toEqual(['p1']);
    sql.nextRows = [{ reply_count: '2' }];
    expect(await store.countAttributedReplies('p1')).toBe(2);
    sql.nextRows = [{ reply_count: null }];
    expect(await store.countAttributedReplies('p1')).toBe(0);
    sql.nextRows = [{}];
    expect(await store.countAttributedReplies('p1')).toBe(0);
  });

  it('listPostsByAccount selects live top-level notes for the account with replyCount', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        reply_count: '2',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listPostsByAccount('acc', 50);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/reply_count/);
    expect(sql.queries[0]?.text).toMatch(
      /child\.account_id IS NOT NULL\s+OR \(child\.author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(child\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.params).toEqual(['acc', 50]);
    expect(listed[0]?.id).toBe('m1');
    expect(listed[0]?.replyCount).toBe(2);
    sql.nextRows = [
      {
        id: 'm2',
        account_id: 'acc',
        name: 'Ada',
        text: 'no count',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
      },
    ];
    const listedNull = await store.listPostsByAccount('acc', 10);
    expect(listedNull[0]?.replyCount).toBe(0);
  });

  it('countShopsByAccount selects live owned hashtag-token notes and maps empty counts', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.countShopsByAccount('acc')).toBe(0);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/text ~\* \$2/);
    expect(sql.queries[0]?.text).toMatch(
      /shop_account_id = \$1 OR \(shop_account_id IS NULL AND account_id = \$1\)/,
    );
    expect(sql.queries[0]?.params).toEqual(['acc', '#21giftsshop([^a-z0-9_]|$)']);
    sql.nextRows = [{ shop_count: null }];
    expect(await store.countShopsByAccount('acc')).toBe(0);
    sql.nextRows = [{}];
    expect(await store.countShopsByAccount('acc')).toBe(0);
    sql.nextRows = [{ shop_count: '3' }];
    expect(await store.countShopsByAccount('acc')).toBe(3);
  });

  it('listShopsByAccount selects live owned hashtag-token notes with replyCount', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'shop-1',
        account_id: 'acc',
        name: 'Ada',
        text: '#21GiftsShop',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        reply_count: '2',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listShopsByAccount('acc', 50);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/text ~\* \$2/);
    expect(sql.queries[0]?.text).toMatch(
      /shop_account_id = \$1 OR \(shop_account_id IS NULL AND account_id = \$1\)/,
    );
    expect(sql.queries[0]?.text).toMatch(
      /child\.account_id IS NOT NULL\s+OR \(child\.author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(child\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT \$3/);
    expect(sql.queries[0]?.params).toEqual(['acc', '#21giftsshop([^a-z0-9_]|$)', 50]);
    expect(listed[0]?.replyCount).toBe(2);
    sql.nextRows = [
      {
        id: 'shop-2',
        account_id: 'acc',
        name: 'Ada',
        text: '#21GiftsShop',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
      },
    ];
    expect((await store.listShopsByAccount('acc', 10))[0]?.replyCount).toBe(0);
  });

  it('countCreditsByAccount selects live authored repayable notes and maps empty counts', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.countCreditsByAccount('acc')).toBe(0);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/goal_repayable IS TRUE/);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).not.toMatch(/shop_account_id/);
    expect(sql.queries[0]?.text).not.toMatch(/text ~\*/);
    expect(sql.queries[0]?.params).toEqual(['acc']);
    sql.nextRows = [{ credit_count: null }];
    expect(await store.countCreditsByAccount('acc')).toBe(0);
    sql.nextRows = [{}];
    expect(await store.countCreditsByAccount('acc')).toBe(0);
    sql.nextRows = [{ credit_count: '3' }];
    expect(await store.countCreditsByAccount('acc')).toBe(3);
  });

  it('listCreditsByAccount selects live authored repayable notes with replyCount', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'credit-1',
        account_id: 'acc',
        name: 'Ada',
        text: 'loan',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        reply_count: '2',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listCreditsByAccount('acc', 50);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/goal_repayable IS TRUE/);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    const creditWhere = sql.queries[0]?.text.split(/FROM message\s+WHERE/)[1] ?? '';
    expect(creditWhere).not.toMatch(/shop_account_id/);
    expect(sql.queries[0]?.text).not.toMatch(/text ~\*/);
    expect(sql.queries[0]?.text).toMatch(
      /child\.account_id IS NOT NULL\s+OR \(child\.author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(child\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT \$2/);
    expect(sql.queries[0]?.params).toEqual(['acc', 50]);
    expect(listed[0]?.replyCount).toBe(2);
    sql.nextRows = [
      {
        id: 'credit-2',
        account_id: 'acc',
        name: 'Ada',
        text: 'loan',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
      },
    ];
    expect((await store.listCreditsByAccount('acc', 10))[0]?.replyCount).toBe(0);
  });

  it('listRepliesByAccount selects live replies for the account newest-first', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'r1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        parent_id: 'm1',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listRepliesByAccount('acc', 50);
    expect(sql.queries[0]?.text).toMatch(/account_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.params).toEqual(['acc', 50]);
    expect(listed[0]?.id).toBe('r1');
    expect(listed[0]?.parentId).toBe('m1');
    expect(listed[0]).not.toHaveProperty('replyCount');
  });

  it('countByPubkey aggregates live posts and zapper replies for the pubkey', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const pubkey = 'aa'.repeat(32);
    sql.nextRows = [];
    expect(await store.countByPubkey(pubkey.toUpperCase())).toEqual({
      postCount: 0,
      replyCount: 0,
    });
    expect(sql.queries[0]?.text).toMatch(/lower\(author_pubkey\) = \$1/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/author_pubkey IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/COUNT\(\*\) FILTER \(WHERE parent_id IS NULL\)/);
    expect(sql.queries[0]?.text).toMatch(
      /EXISTS \(SELECT 1 FROM nostr_zapper z WHERE z\.pubkey = \$1\)/,
    );
    expect(sql.queries[0]?.params).toEqual([pubkey]);
    sql.nextRows = [{ post_count: '3', reply_count: '12' }];
    expect(await store.countByPubkey(pubkey)).toEqual({ postCount: 3, replyCount: 12 });
    sql.nextRows = [{ post_count: null, reply_count: null }];
    expect(await store.countByPubkey(pubkey)).toEqual({ postCount: 0, replyCount: 0 });
    sql.nextRows = [{}];
    expect(await store.countByPubkey(pubkey)).toEqual({ postCount: 0, replyCount: 0 });
  });

  it('listPostsByPubkey selects live top-level notes for the pubkey with replyCount', async () => {
    const sql = new MockSql();
    const pubkey = 'aa'.repeat(32);
    sql.nextRows = [
      {
        id: 'm1',
        account_id: null,
        name: 'Ada',
        text: 'hi',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        reply_count: '2',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listPostsByPubkey(pubkey.toUpperCase(), 50);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/lower\(author_pubkey\) = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/reply_count/);
    expect(sql.queries[0]?.text).toMatch(
      /child\.account_id IS NOT NULL\s+OR \(child\.author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(child\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT \$2/);
    expect(sql.queries[0]?.params).toEqual([pubkey, 50]);
    expect(listed[0]?.id).toBe('m1');
    expect(listed[0]?.replyCount).toBe(2);
    sql.nextRows = [
      {
        id: 'm2',
        account_id: null,
        name: 'Ada',
        text: 'no count',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
      },
    ];
    const listedNull = await store.listPostsByPubkey(pubkey, 10);
    expect(listedNull[0]?.replyCount).toBe(0);
  });

  it('countShopsByPubkey selects live unassigned external hashtag-token notes and maps empty counts', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const pubkey = 'aa'.repeat(32);
    expect(await store.countShopsByPubkey(pubkey.toUpperCase())).toBe(0);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/shop_account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/author_pubkey IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/lower\(author_pubkey\) = \$1/);
    expect(sql.queries[0]?.text).toMatch(/text ~\* \$2/);
    expect(sql.queries[0]?.params).toEqual([pubkey, '#21giftsshop([^a-z0-9_]|$)']);
    sql.nextRows = [{ shop_count: null }];
    expect(await store.countShopsByPubkey(pubkey)).toBe(0);
    sql.nextRows = [{}];
    expect(await store.countShopsByPubkey(pubkey)).toBe(0);
    sql.nextRows = [{ shop_count: '3' }];
    expect(await store.countShopsByPubkey(pubkey)).toBe(3);
  });

  it('listShopsByPubkey selects live unassigned external hashtag-token notes with replyCount', async () => {
    const sql = new MockSql();
    const pubkey = 'aa'.repeat(32);
    sql.nextRows = [
      {
        id: 'shop-1',
        account_id: null,
        name: 'Ada',
        text: '#21GiftsShop',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        reply_count: '2',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listShopsByPubkey(pubkey.toUpperCase(), 50);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/shop_account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/author_pubkey IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/lower\(author_pubkey\) = \$1/);
    expect(sql.queries[0]?.text).toMatch(/text ~\* \$2/);
    expect(sql.queries[0]?.text).toMatch(
      /child\.account_id IS NOT NULL\s+OR \(child\.author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(child\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT \$3/);
    expect(sql.queries[0]?.params).toEqual([pubkey, '#21giftsshop([^a-z0-9_]|$)', 50]);
    expect(listed[0]?.replyCount).toBe(2);
    sql.nextRows = [
      {
        id: 'shop-2',
        account_id: null,
        name: 'Ada',
        text: '#21GiftsShop',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
      },
    ];
    expect((await store.listShopsByPubkey(pubkey, 10))[0]?.replyCount).toBe(0);
  });

  it('countCreditsByPubkey selects live external repayable notes and maps empty counts', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const pubkey = 'aa'.repeat(32);
    expect(await store.countCreditsByPubkey(pubkey.toUpperCase())).toBe(0);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/goal_repayable IS TRUE/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/author_pubkey IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/lower\(author_pubkey\) = \$1/);
    expect(sql.queries[0]?.text).not.toMatch(/shop_account_id/);
    expect(sql.queries[0]?.text).not.toMatch(/text ~\*/);
    expect(sql.queries[0]?.params).toEqual([pubkey]);
    sql.nextRows = [{ credit_count: null }];
    expect(await store.countCreditsByPubkey(pubkey)).toBe(0);
    sql.nextRows = [{}];
    expect(await store.countCreditsByPubkey(pubkey)).toBe(0);
    sql.nextRows = [{ credit_count: '3' }];
    expect(await store.countCreditsByPubkey(pubkey)).toBe(3);
  });

  it('listCreditsByPubkey selects live external repayable notes with replyCount', async () => {
    const sql = new MockSql();
    const pubkey = 'aa'.repeat(32);
    sql.nextRows = [
      {
        id: 'credit-1',
        account_id: null,
        name: 'Ada',
        text: 'loan',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        reply_count: '2',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listCreditsByPubkey(pubkey.toUpperCase(), 50);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/goal_repayable IS TRUE/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/author_pubkey IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/lower\(author_pubkey\) = \$1/);
    const creditWhere = sql.queries[0]?.text.split(/FROM message\s+WHERE/)[1] ?? '';
    expect(creditWhere).not.toMatch(/shop_account_id/);
    expect(sql.queries[0]?.text).not.toMatch(/text ~\*/);
    expect(sql.queries[0]?.text).toMatch(
      /child\.account_id IS NOT NULL\s+OR \(child\.author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(child\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT \$2/);
    expect(sql.queries[0]?.params).toEqual([pubkey, 50]);
    expect(listed[0]?.replyCount).toBe(2);
    sql.nextRows = [
      {
        id: 'credit-2',
        account_id: null,
        name: 'Ada',
        text: 'loan',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
      },
    ];
    expect((await store.listCreditsByPubkey(pubkey, 10))[0]?.replyCount).toBe(0);
  });

  it('listRepliesByPubkey selects live zapper replies for the pubkey newest-first', async () => {
    const sql = new MockSql();
    const pubkey = 'aa'.repeat(32);
    sql.nextRows = [
      {
        id: 'r1',
        account_id: null,
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        parent_id: 'm1',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listRepliesByPubkey(pubkey.toUpperCase(), 50);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/lower\(author_pubkey\) = \$1/);
    expect(sql.queries[0]?.text).toMatch(
      /EXISTS \(SELECT 1 FROM nostr_zapper z WHERE z\.pubkey = \$1\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).not.toMatch(/reply_count/);
    expect(sql.queries[0]?.params).toEqual([pubkey, 50]);
    expect(listed[0]?.id).toBe('r1');
    expect(listed[0]?.parentId).toBe('m1');
    expect(listed[0]).not.toHaveProperty('replyCount');
  });

  it('maps rows with has_photo and uses list SQL without selecting photo bytes', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: true,
        video_content_type: 'video/mp4',
      },
      {
        id: 'm2',
        account_id: 'acc',
        name: 'Bob',
        text: 'yo',
        created_at: '2026-08-27T12:00:00.000Z',
        has_photo: false,
        video_content_type: '',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listLatest(50);
    expect(sql.queries[0]?.text).toMatch(/has_photo/);
    expect(sql.queries[0]?.text).toMatch(/event_id/);
    expect(sql.queries[0]?.text).toMatch(/goal_sats/);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NULL AND deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/reply_count/);
    expect(sql.queries[0]?.text).toMatch(/child\.deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(
      /child\.account_id IS NOT NULL\s+OR \(child\.author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(child\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC\s+LIMIT \$1/);
    expect(sql.queries[0]?.text).not.toMatch(/SELECT[^;]*\bphoto\b(?!\s+IS\s+NOT\s+NULL)/i);
    expect(sql.queries[0]?.params).toEqual([50]);
    expect(listed[0]?.id).toBe('m1');
    expect(listed[0]?.hasPhoto).toBe(true);
    expect(listed[0]?.hasVideo).toBe(true);
    expect(listed[0]?.sats).toBe(0);
    expect(listed[0]?.goalSats).toBeNull();
    expect(listed[0]?.replyCount).toBe(0);
    expect(listed[1]?.id).toBe('m2');
    expect(listed[1]?.hasPhoto).toBe(false);
    expect(listed[1]?.hasVideo).toBe(false);
  });

  it('listDebug selects all rows newest-first including hidden and replies', async () => {
    const sql = new MockSql();
    const hiddenAt = new Date('2026-09-01T00:00:00.000Z');
    sql.nextRows = [
      {
        id: 'reply',
        account_id: 'acc',
        name: 'Ada',
        text: 'child',
        created_at: new Date('2026-08-03T00:00:00.000Z'),
        has_photo: false,
        parent_id: 'hidden',
        deleted_at: null,
        deleted_by: null,
      },
      {
        id: 'hidden',
        account_id: 'acc',
        name: 'Ada',
        text: 'hidden',
        created_at: new Date('2026-08-02T00:00:00.000Z'),
        has_photo: false,
        parent_id: null,
        deleted_at: hiddenAt,
        deleted_by: 'staff',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listDebug(200);
    expect(sql.queries[0]?.text).toMatch(
      /FROM message ORDER BY created_at DESC, id DESC LIMIT \$1/,
    );
    expect(sql.queries[0]?.text).not.toMatch(/FROM message WHERE/);
    expect(sql.queries[0]?.text).not.toMatch(/SELECT[^;]*\bphoto\b(?!\s+IS\s+NOT\s+NULL)/i);
    expect(sql.queries[0]?.params).toEqual([200]);
    expect(listed.map((row) => row.id)).toEqual(['reply', 'hidden']);
    expect(listed[0]?.parentId).toBe('hidden');
    expect(listed[1]?.deletedAt?.toISOString()).toBe(hiddenAt.toISOString());
    expect(listed[1]?.deletedBy).toBe('staff');
  });

  it('listHidden returns [] when empty', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const listed = await new PostgresMessageStore(sql).listHidden(200);
    expect(sql.queries[0]?.text).toMatch(
      /FROM message WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC LIMIT \$1/,
    );
    expect(sql.queries[0]?.params).toEqual([200]);
    expect(listed).toEqual([]);
  });

  it('listHidden selects only hidden rows newest-hidden-first including replies', async () => {
    const sql = new MockSql();
    const later = new Date('2026-09-02T00:00:00.000Z');
    const earlier = new Date('2026-09-01T00:00:00.000Z');
    sql.nextRows = [
      {
        id: 'zb',
        account_id: 'acc',
        name: 'Ada',
        text: 'newer',
        created_at: new Date('2026-08-02T00:00:00.000Z'),
        has_photo: false,
        parent_id: null,
        deleted_at: later,
        deleted_by: 'staff',
      },
      {
        id: 'za',
        account_id: 'acc',
        name: 'Ada',
        text: 'tie',
        created_at: new Date('2026-08-02T00:00:00.000Z'),
        has_photo: false,
        parent_id: null,
        deleted_at: later,
        deleted_by: 'staff',
      },
      {
        id: 'reply',
        account_id: 'acc',
        name: 'Ada',
        text: 'child',
        created_at: new Date('2026-08-03T00:00:00.000Z'),
        has_photo: false,
        parent_id: 'zb',
        deleted_at: earlier,
        deleted_by: 'staff',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listHidden(200);
    expect(sql.queries[0]?.text).toMatch(
      /FROM message WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC LIMIT \$1/,
    );
    expect(sql.queries[0]?.text).not.toMatch(/SELECT[^;]*\bphoto\b(?!\s+IS\s+NOT\s+NULL)/i);
    expect(sql.queries[0]?.params).toEqual([200]);
    expect(listed.map((row) => row.id)).toEqual(['zb', 'za', 'reply']);
    expect(listed[2]?.parentId).toBe('zb');
    expect(listed[0]?.deletedAt?.toISOString()).toBe(later.toISOString());
    expect(listed[0]?.deletedBy).toBe('staff');
  });

  it('listHidden caps at limit', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'only',
        account_id: 'acc',
        name: 'Ada',
        text: 'hidden',
        created_at: new Date('2026-08-02T00:00:00.000Z'),
        has_photo: false,
        deleted_at: new Date('2026-09-01T00:00:00.000Z'),
        deleted_by: 'staff',
      },
    ];
    const listed = await new PostgresMessageStore(sql).listHidden(1);
    expect(sql.queries[0]?.params).toEqual([1]);
    expect(listed.map((row) => row.id)).toEqual(['only']);
  });

  it('listHidden copies photo and video flags without selecting photo bytes', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'photo',
        account_id: 'acc',
        name: 'Ada',
        text: '',
        created_at: new Date('2026-08-01T00:00:00.000Z'),
        has_photo: true,
        video_content_type: null,
        deleted_at: new Date('2026-09-01T00:00:00.000Z'),
        deleted_by: 'staff',
      },
      {
        id: 'vid',
        account_id: 'acc',
        name: 'Ada',
        text: 'clip',
        created_at: new Date('2026-08-02T00:00:00.000Z'),
        has_photo: false,
        video_content_type: 'video/mp4',
        deleted_at: new Date('2026-09-01T00:00:00.000Z'),
        deleted_by: 'staff',
      },
    ];
    const listed = await new PostgresMessageStore(sql).listHidden(10);
    expect(sql.queries[0]?.text).not.toMatch(/SELECT[^;]*\bphoto\b(?!\s+IS\s+NOT\s+NULL)/i);
    expect(listed[0]?.hasPhoto).toBe(true);
    expect(listed[0]).not.toHaveProperty('bytes');
    expect(listed[0]).not.toHaveProperty('photo');
    expect(listed[1]?.hasVideo).toBe(true);
    expect(listed[1]?.videoContentType).toBe('video/mp4');
  });

  it('listIdsByPrefix selects matching ids without photo bytes', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'D70C4763-3033-43da-817a-2c7de9938f27' }];
    const listed = await new PostgresMessageStore(sql).listIdsByPrefix('D70C4763');
    expect(sql.queries[0]?.text).toMatch(/SELECT id::text AS id FROM message/);
    expect(sql.queries[0]?.text).toMatch(/WHERE lower\(id::text\) LIKE \$1 \|\| '%'/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT 2/);
    expect(sql.queries[0]?.params).toEqual(['d70c4763']);
    expect(sql.queries[0]?.text).not.toMatch(/photo/);
    expect(listed).toEqual(['D70C4763-3033-43da-817a-2c7de9938f27']);
  });

  it('listIdsByPrefix returns [] when empty', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    expect(await new PostgresMessageStore(sql).listIdsByPrefix('d70c4763')).toEqual([]);
  });

  it('maps a SQL place pin and drops a non-numeric or empty label', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'pin',
        account_id: 'acc',
        name: 'Ada',
        text: 'here',
        created_at: new Date('2026-08-01T00:00:00.000Z'),
        has_photo: false,
        place_lat: '14.6',
        place_lng: 120.98,
        place_label: 'Happyland',
        deleted_at: new Date('2026-09-01T00:00:00.000Z'),
        deleted_by: 'staff',
      },
      {
        id: 'blank',
        account_id: 'acc',
        name: 'Ada',
        text: 'x',
        created_at: new Date('2026-08-02T00:00:00.000Z'),
        has_photo: false,
        place_lat: 1,
        place_lng: 2,
        place_label: '',
        deleted_at: new Date('2026-09-01T00:00:00.000Z'),
        deleted_by: 'staff',
      },
      {
        id: 'bad',
        account_id: 'acc',
        name: 'Ada',
        text: 'x',
        created_at: new Date('2026-08-03T00:00:00.000Z'),
        has_photo: false,
        place_lat: 'nope',
        place_lng: 2,
        place_label: 'x',
        deleted_at: new Date('2026-09-01T00:00:00.000Z'),
        deleted_by: 'staff',
      },
    ];
    const listed = await new PostgresMessageStore(sql).listHidden(10);
    expect(listed[0]?.place).toEqual({
      lat: 14.6,
      lng: 120.98,
      label: 'Happyland',
      address: null,
    });
    expect(listed[1]?.place).toEqual({ lat: 1, lng: 2, label: null, address: null });
    expect(listed[2]?.place).toBeNull();
  });

  it('maps a SQL place address when all five columns are present', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'pin',
        account_id: 'acc',
        name: 'Ada',
        text: 'here',
        created_at: new Date('2026-08-01T00:00:00.000Z'),
        has_photo: false,
        place_lat: '47.3',
        place_lng: 8.5,
        place_label: 'Stall',
        place_street: 'Bahnhofstrasse',
        place_house_number: '1',
        place_postal_code: '8001',
        place_city: 'Zürich',
        place_country: 'CH',
        deleted_at: new Date('2026-09-01T00:00:00.000Z'),
        deleted_by: 'staff',
      },
    ];
    const listed = await new PostgresMessageStore(sql).listHidden(10);
    expect(listed[0]?.place).toEqual({
      lat: 47.3,
      lng: 8.5,
      label: 'Stall',
      address: {
        street: 'Bahnhofstrasse',
        houseNumber: '1',
        postalCode: '8001',
        city: 'Zürich',
        country: 'CH',
      },
    });
  });

  it('maps a shop account whenever the id is non-empty, with a null username when it is blank', async () => {
    const sql = new MockSql();
    const hiddenAt = new Date('2026-09-01T00:00:00.000Z');
    const base = {
      account_id: 'acc',
      name: 'Ada',
      text: 'shop',
      created_at: new Date('2026-08-01T00:00:00.000Z'),
      has_photo: false,
      deleted_at: hiddenAt,
      deleted_by: 'staff',
    };
    sql.nextRows = [
      {
        ...base,
        id: 'full',
        shop_account_id: 'shop-acc',
        shop_username: 'ada',
        shop_name: 'Ada',
      },
      {
        ...base,
        id: 'empty-name',
        shop_account_id: 'shop-acc',
        shop_username: 'ada',
        shop_name: '',
      },
      {
        ...base,
        id: 'null-name',
        shop_account_id: 'shop-acc',
        shop_username: 'ada',
        shop_name: null,
      },
      {
        ...base,
        id: 'padded-user',
        shop_account_id: 'shop-acc',
        shop_username: ' ada ',
        shop_name: 'Ada',
      },
      {
        ...base,
        id: 'blank-user',
        shop_account_id: 'shop-acc',
        shop_username: '   ',
        shop_name: 'Ada',
      },
      {
        ...base,
        id: 'null-user',
        shop_account_id: 'shop-acc',
        shop_username: null,
        shop_name: 'Ada',
      },
      {
        ...base,
        id: 'empty-id',
        shop_account_id: '',
        shop_username: 'ada',
        shop_name: 'Ada',
      },
      {
        ...base,
        id: 'null-id',
        shop_account_id: null,
        shop_username: 'ada',
        shop_name: 'Ada',
      },
      { ...base, id: 'absent' },
    ];
    const listed = await new PostgresMessageStore(sql).listHidden(20);
    expect(sql.queries[0]?.text).toMatch(/shop_account_id/);
    expect(sql.queries[0]?.text).toMatch(
      /\(SELECT username FROM account WHERE account\.id = message\.shop_account_id\) AS shop_username/,
    );
    expect(sql.queries[0]?.text).toMatch(
      /\(SELECT name FROM account WHERE account\.id = message\.shop_account_id\) AS shop_name/,
    );
    const byId = new Map(listed.map((row) => [row.id, row.shopAccount]));
    expect(byId.get('full')).toEqual({ id: 'shop-acc', username: 'ada', name: 'Ada' });
    expect(byId.get('empty-name')).toEqual({ id: 'shop-acc', username: 'ada', name: '' });
    expect(byId.get('null-name')).toEqual({ id: 'shop-acc', username: 'ada', name: '' });
    expect(byId.get('padded-user')).toEqual({ id: 'shop-acc', username: ' ada ', name: 'Ada' });
    expect(byId.get('blank-user')).toEqual({ id: 'shop-acc', username: null, name: 'Ada' });
    expect(byId.get('null-user')).toEqual({ id: 'shop-acc', username: null, name: 'Ada' });
    expect(byId.get('empty-id')).toBeNull();
    expect(byId.get('null-id')).toBeNull();
    expect(byId.get('absent')).toBeNull();
  });

  it('listPlaces selects live top-level pins newest-first without photo', async () => {
    const sql = new MockSql();
    const createdAt = new Date('2026-08-28T12:00:00.000Z');
    sql.nextRows = [
      {
        id: 'pin-1',
        name: 'Ada',
        text: 'A sufficiently long shop description #21GiftsShop',
        created_at: createdAt,
        place_lat: '47.3',
        place_lng: '8.5',
        place_label: 'Zürich',
        place_street: 'Langstrasse',
        place_house_number: '1',
        place_postal_code: '8004',
        place_city: 'Zürich',
        place_country: 'CH',
        shop_account_id: 'shop-acc',
        shop_nostr_pubkey: null,
        shop: true,
      },
    ];
    const listed = await new PostgresMessageStore(sql).listPlaces(10);
    expect(sql.queries[0]?.text).toMatch(
      /SELECT id, name, created_at, place_lat, place_lng, place_label,\s+place_street, place_house_number, place_postal_code, place_city, place_country,\s+account_id, shop_account_id, text,\s+\(text ~\* \$2\) AS shop/,
    );
    expect(sql.queries[0]?.text).toMatch(
      /WHERE parent_id IS NULL AND deleted_at IS NULL\s+AND place_lat IS NOT NULL AND place_lng IS NOT NULL/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC\s+LIMIT \$1/);
    expect(sql.queries[0]?.text).not.toMatch(/photo/);
    expect(sql.queries[0]?.params).toEqual([10, '#21giftsshop([^a-z0-9_]|$)']);
    expect(listed).toEqual([
      {
        id: 'pin-1',
        name: 'Ada',
        createdAt,
        lat: 47.3,
        lng: 8.5,
        label: 'Zürich',
        address: {
          street: 'Langstrasse',
          houseNumber: '1',
          postalCode: '8004',
          city: 'Zürich',
          country: 'CH',
        },
        accountId: undefined,
        shop: true,
        shopNpub: null,
      },
    ]);
  });

  it('listPlaces maps a string created_at and a null label', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'pin-2',
        name: 'Ada',
        created_at: '2026-08-28T12:00:00.000Z',
        place_lat: 1,
        place_lng: 2,
        place_label: null,
      },
    ];
    const listed = await new PostgresMessageStore(sql).listPlaces(1);
    expect(listed[0]?.createdAt.toISOString()).toBe('2026-08-28T12:00:00.000Z');
    expect(listed[0]?.lat).toBe(1);
    expect(listed[0]?.lng).toBe(2);
    expect(listed[0]?.label).toBeNull();
    expect(listed[0]?.address).toBeNull();
    expect(listed[0]?.shop).toBe(false);
  });

  it('listPlaces maps a complete structured address', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'pin-addr',
        name: 'Ada',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        place_lat: 47.3,
        place_lng: 8.5,
        place_label: 'Stall',
        place_street: 'Bahnhofstrasse',
        place_house_number: '1',
        place_postal_code: '8001',
        place_city: 'Zürich',
        place_country: 'CH',
        account_id: 'acc',
        shop: true,
      },
    ];
    const listed = await new PostgresMessageStore(sql).listPlaces(1);
    expect(listed[0]?.address).toEqual({
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    });
  });

  it('listPlaces maps an undefined place_label to null', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'pin-2',
        name: 'Ada',
        created_at: '2026-08-28T12:00:00.000Z',
        place_lat: 1,
        place_lng: 2,
      },
    ];
    const listed = await new PostgresMessageStore(sql).listPlaces(1);
    expect(listed[0]?.label).toBeNull();
    expect(listed[0]?.address).toBeNull();
  });

  it('listShopPins selects live tagged shop pins with an identity and maps them', async () => {
    const sql = new MockSql();
    const pubkey = 'ab'.repeat(32);
    const base = {
      text: 'Fresh coffee and cake every morning.\n\n#21GiftsShop',
      place_lat: '47.37',
      place_lng: '8.54',
      place_label: 'Stall',
      place_street: 'Bahnhofstrasse',
      place_house_number: '1',
      place_postal_code: '8001',
      place_city: 'Zürich',
      place_country: 'CH',
      shop_account_id: 'shop-acc',
      shop_nostr_pubkey: pubkey,
    };
    sql.nextRows = [
      { ...base, id: 'listed', photo_content_type: 'image/webp' },
      { ...base, id: 'no-photo', photo_content_type: null },
      { ...base, id: 'odd-photo', photo_content_type: 'image/gif' },
      { ...base, id: 'incomplete', text: 'Cafe #21GiftsShop', photo_content_type: null },
      {
        ...base,
        id: 'no-address',
        place_label: undefined,
        place_street: null,
        photo_content_type: null,
      },
    ];
    const listed = await new PostgresMessageStore(sql).listShopPins(5);
    const query = sql.queries[0]?.text ?? '';
    expect(query).toMatch(/JOIN shop_identity s ON s\.message_id = m\.id/);
    expect(query).toMatch(
      /WHERE m\.parent_id IS NULL AND m\.deleted_at IS NULL\s+AND m\.place_lat IS NOT NULL AND m\.place_lng IS NOT NULL\s+AND m\.shop_account_id IS NOT NULL\s+AND m\.text ~\* \$2/,
    );
    expect(query).toMatch(/ORDER BY m\.created_at DESC, m\.id DESC\s+LIMIT \$1/);
    expect(query).toMatch(/CASE WHEN m\.photo IS NOT NULL THEN m\.photo_content_type END/);
    expect(query).not.toMatch(/m\.photo,/);
    expect(sql.queries[0]?.params).toEqual([5, '#21giftsshop([^a-z0-9_]|$)']);
    expect(listed[0]).toEqual({
      id: 'listed',
      text: base.text,
      place: {
        lat: 47.37,
        lng: 8.54,
        label: 'Stall',
        address: {
          street: 'Bahnhofstrasse',
          houseNumber: '1',
          postalCode: '8001',
          city: 'Zürich',
          country: 'CH',
        },
      },
      shopNpub: nip19.npubEncode(pubkey),
      photoContentType: 'image/webp',
    });
    expect(listed.map((row) => row.photoContentType)).toEqual([
      'image/webp',
      null,
      null,
      null,
      null,
    ]);
    expect(listed[3]?.shopNpub).toBeNull();
    expect(listed[4]?.place).toEqual({ lat: 47.37, lng: 8.54, label: null, address: null });
    expect(listed[4]?.shopNpub).toBeNull();
  });

  it('listLiveAssignedShops selects live assigned shops without a hashtag filter', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'n1', shop_account_id: 'shop-acc', text: 'plain' }];
    const listed = await new PostgresMessageStore(sql).listLiveAssignedShops();
    expect(sql.queries[0]?.text).toMatch(/SELECT id, shop_account_id, text/);
    expect(sql.queries[0]?.text).toMatch(
      /WHERE parent_id IS NULL AND deleted_at IS NULL AND shop_account_id IS NOT NULL/,
    );
    expect(sql.queries[0]?.text).not.toMatch(/21GiftsShop/);
    expect(sql.queries[0]?.text).not.toMatch(/~\*/);
    expect(listed).toEqual([{ id: 'n1', accountId: 'shop-acc', text: 'plain' }]);
  });

  it('create binds capture time and place', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hello',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const created = await store.create(row);
    expect(sql.executes[0]?.text).toMatch(
      /INSERT INTO message \(\s*id, account_id, name, text, photo, photo_content_type, video_content_type, created_at,\s*nostr_publish_state, sats, parent_id, author_pubkey, event_id, nostr_event, content_fp, goal_sats,\s*fiat_usd, fiat_chf, fiat_eur, fiat_php, photo_taken_at, video_taken_at,\s*place_lat, place_lng, place_label, place_street, place_house_number, place_postal_code, place_city, place_country,\s*goal_currency, goal_amount, goal_fiat_usd, goal_fiat_chf, goal_fiat_eur, goal_fiat_php, goal_repayable, goal_term_days,\s*shop_account_id, received_sats, received_fiat_usd, received_fiat_chf, received_fiat_eur, received_fiat_php,\s*mentions, goal_amount_text\s*\)/,
    );
    expect(sql.executes[0]?.text).toMatch(
      /\$14::jsonb,\$15,\$16,\s*\$17::numeric,\$18::numeric,\$19::numeric,\$20::numeric,\$21,\$22,\$23,\$24,\$25,\$26,\$27,\$28,\$29,\$30,\s*\$31,\$32::numeric,\$33::numeric,\$34::numeric,\$35::numeric,\$36::numeric,\$37,\$38,\$39,\s*\$40,\$41::numeric,\$42::numeric,\$43::numeric,\$44::numeric,\$72::jsonb,\$73/,
    );
    expect(sql.executes[0]?.text).not.toMatch(/ON CONFLICT/i);
    expect(sql.executes[0]?.params.slice(0, 44)).toEqual([
      'm1',
      'acc',
      'Ada',
      'hello',
      null,
      null,
      null,
      row.createdAt,
      'pending',
      0,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    expect(sql.executes[0]?.params).toHaveLength(73);
    expect(sql.executes[0]?.params.slice(44, 71)).toEqual(Array(27).fill(null));
    expect(sql.executes[0]?.params[71]).toBe('[]');
    expect(sql.executes[0]?.params[72]).toBeNull();
    expect(created.id).toBe(row.id);
    expect(created.hasVideo).toBe(false);
    expect(created.receivedSats).toBe(0);
    expect(created.goalSats).toBeNull();
    expect(created.goalRepayable).toBeNull();
    expect(created.goalTermDays).toBeNull();
    expect(created).not.toBe(row);
    const priced = await store.create(
      { ...row, id: 'm-priced', sats: 1000 },
      undefined,
      undefined,
      undefined,
      { usd: '1.00', chf: null, eur: '0.90', php: null },
    );
    expect(priced.amountUsd).toBe('1.00');
    expect(priced.amountChf).toBeNull();
    expect(priced.amountEur).toBe('0.90');
    expect(priced.amountPhp).toBeNull();
    expect(sql.executes[1]?.params.slice(16, 44)).toEqual([
      '1.00',
      null,
      '0.90',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
  });

  it('create binds a positive goalSats and listLatest maps goal_sats', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'm-goal',
      accountId: 'acc',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
    };
    const created = await store.create(row);
    expect(sql.executes[0]?.params[15]).toBe(21000);
    expect(sql.executes[0]?.params.slice(16, 44)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    expect(created.goalSats).toBe(21000);
    expect(created.goalRepayable).toBeNull();
    expect(created.goalTermDays).toBeNull();
    sql.nextRows = [
      {
        id: 'm-goal',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '21000',
      },
    ];
    const listed = await store.listLatest(10);
    expect(listed[0]?.goalSats).toBe(21000);
    expect(listed[0]?.goalRepayable).toBeNull();
    expect(listed[0]?.goalTermDays).toBeNull();
  });

  it('create binds goal_repayable true and listLatest maps it', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'm-repay',
      accountId: 'acc',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
      goalRepayable: true,
    };
    const created = await store.create(row);
    expect(sql.executes[0]?.params[15]).toBe(21000);
    expect(sql.executes[0]?.params[36]).toBe(true);
    expect(sql.executes[0]?.params[37]).toBeNull();
    expect(created.goalRepayable).toBe(true);
    expect(created.goalTermDays).toBeNull();
    sql.nextRows = [
      {
        id: 'm-repay',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '21000',
        goal_repayable: true,
      },
    ];
    const listed = await store.listLatest(10);
    expect(listed[0]?.goalRepayable).toBe(true);
    expect(listed[0]?.goalTermDays).toBeNull();
  });

  it('create binds goal_term_days and listLatest maps it', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'm-term',
      accountId: 'acc',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
      goalRepayable: true,
      goalTermDays: 30,
    };
    const created = await store.create(row);
    expect(sql.executes[0]?.params[36]).toBe(true);
    expect(sql.executes[0]?.params[37]).toBe(30);
    expect(created.goalTermDays).toBe(30);
    sql.nextRows = [
      {
        id: 'm-term',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '21000',
        goal_repayable: true,
        goal_term_days: '30',
      },
    ];
    const listed = await store.listLatest(10);
    expect(listed[0]?.goalTermDays).toBe(30);
  });

  it('listLatest maps goal_funded_at from a Date and from text', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const funded = new Date('2026-09-26T12:00:00.000Z');
    sql.nextRows = [
      {
        id: 'm-funded',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '21',
        goal_repayable: true,
        goal_funded_at: funded,
      },
    ];
    expect((await store.listLatest(10))[0]?.goalFundedAt).toEqual(funded);
    sql.nextRows = [
      {
        id: 'm-funded-text',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: '2026-08-28T12:00:00.000Z',
        has_photo: false,
        goal_sats: '21',
        goal_repayable: true,
        goal_funded_at: '2026-09-26T12:00:00.000Z',
      },
    ];
    expect((await store.listLatest(10))[0]?.goalFundedAt).toEqual(funded);
  });

  it('create with non-null parentId uses INSERT SELECT WHERE EXISTS on a live parent', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'child-1' }];
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'child-1',
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'parent-1',
    };
    const created = await store.create(row);
    expect(sql.executes).toEqual([]);
    expect(sql.queries[0]?.text).toMatch(
      /INSERT INTO message \(\s*id, account_id, name, text, photo, photo_content_type, video_content_type, created_at,\s*nostr_publish_state, sats, parent_id, author_pubkey, event_id, nostr_event, content_fp, goal_sats,\s*fiat_usd, fiat_chf, fiat_eur, fiat_php, photo_taken_at, video_taken_at,\s*place_lat, place_lng, place_label, place_street, place_house_number, place_postal_code, place_city, place_country,\s*goal_currency, goal_amount, goal_fiat_usd, goal_fiat_chf, goal_fiat_eur, goal_fiat_php, goal_repayable, goal_term_days,\s*shop_account_id, received_sats, received_fiat_usd, received_fiat_chf, received_fiat_eur, received_fiat_php,\s*mentions, goal_amount_text\s*\)/,
    );
    expect(sql.queries[0]?.text).toMatch(
      /SELECT\s+\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9,\$10,\$11,\$12,\$13,\$14::jsonb,\$15,\$16,\s*\$17::numeric,\$18::numeric,\$19::numeric,\$20::numeric,\$21,\$22,\$23,\$24,\$25,\$26,\$27,\$28,\$29,\$30,\s*\$31,\$32::numeric,\$33::numeric,\$34::numeric,\$35::numeric,\$36::numeric,\$37,\$38,\$39,\s*\$40,\$41::numeric,\$42::numeric,\$43::numeric,\$44::numeric,\$72::jsonb,\$73/,
    );
    expect(sql.queries[0]?.text).toMatch(
      /WHERE \$11::uuid IS NULL OR EXISTS \(\s*SELECT 1 FROM message p WHERE p\.id = \$11 AND p\.deleted_at IS NULL\s*\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/RETURNING id/);
    expect(sql.queries[0]?.text).not.toMatch(/ON CONFLICT/i);
    expect(sql.queries[0]?.params.slice(0, 44)).toEqual([
      'child-1',
      'acc',
      'Ada',
      'reply',
      null,
      null,
      null,
      row.createdAt,
      'pending',
      0,
      'parent-1',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    expect(sql.queries[0]?.params).toHaveLength(73);
    expect(sql.queries[0]?.params.slice(44, 71)).toEqual(Array(27).fill(null));
    expect(sql.queries[0]?.params[71]).toBe('[]');
    expect(sql.queries[0]?.params[72]).toBeNull();
    expect(created.id).toBe('child-1');
    expect(created.parentId).toBe('parent-1');
  });

  it('create with non-null parentId binds goal_sats null even when the row asked', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'child-goal' }];
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'child-goal',
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'parent-1',
      goalSats: 21000,
    };
    const created = await store.create(row);
    expect(sql.queries[0]?.params[15]).toBeNull();
    expect(sql.queries[0]?.params.slice(16, 44)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    expect(created.goalSats).toBeNull();
    expect(created.goalRepayable).toBeNull();
  });

  it('create binds place lat, lng, and label', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'm-place',
      accountId: 'acc',
      name: 'Ada',
      text: 'pin',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null },
    };
    const created = await store.create(row);
    expect(sql.executes[0]?.params.slice(16, 44)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      47.3,
      8.5,
      'Zürich',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    expect(created.place).toEqual({ lat: 47.3, lng: 8.5, label: 'Zürich', address: null });
  });

  it('create binds a complete place address', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const address = {
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    };
    const created = await store.create({
      id: 'm-addr',
      accountId: 'acc',
      name: 'Ada',
      text: 'pin',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: { lat: 47.3, lng: 8.5, label: 'Stall', address },
    });
    expect(sql.executes[0]?.params.slice(22, 30)).toEqual([
      47.3,
      8.5,
      'Stall',
      'Bahnhofstrasse',
      '1',
      '8001',
      'Zürich',
      'CH',
    ]);
    expect(created.place).toEqual({ lat: 47.3, lng: 8.5, label: 'Stall', address });
  });

  it('create with non-null parentId binds place null even when the row carried a pin', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'child-place' }];
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'child-place',
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'parent-1',
      place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null },
    };
    const created = await store.create(row);
    expect(sql.queries[0]?.params.slice(16, 44)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    expect(created.place).toBeNull();
  });

  it('create with non-null parentId throws when the query returns zero rows and unlinks video', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await expect(
      new PostgresMessageStore(sql).create(
        {
          id: 'm-reply-dead-parent',
          accountId: 'acc',
          name: 'Ada',
          text: 'clip',
          createdAt: new Date(0),
          hasPhoto: false,
          ...unsignedNostrDefaults(),
          parentId: 'missing-parent',
        },
        undefined,
        { contentType: 'video/mp4', bytes: mp4 },
      ),
    ).rejects.toThrow('parent missing or deleted');
    expect(sql.executes).toEqual([]);
    expect(sql.queries[0]?.text).toMatch(
      /WHERE \$11::uuid IS NULL OR EXISTS \(\s*SELECT 1 FROM message p WHERE p\.id = \$11 AND p\.deleted_at IS NULL\s*\)/,
    );
    await expect(
      readFile(videoFilePath(resolveMediaDir(), 'm-reply-dead-parent', 'video/mp4')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('create with non-null parentId returns getById on a 0-row insert when the id exists', async () => {
    const sql = new MockSql();
    sql.queryQueue = [
      [],
      [
        {
          id: 'c-hit',
          account_id: 'acc',
          name: 'Ada',
          text: 'reply',
          created_at: new Date(0),
          has_photo: false,
          parent_id: 'p-hit',
          event_id: null,
          nostr_publish_state: 'pending',
          sats: 0,
        },
      ],
    ];
    const created = await new PostgresMessageStore(sql).create({
      id: 'c-hit',
      accountId: 'acc',
      name: 'Ada',
      text: 'other',
      createdAt: new Date(0),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'p-hit',
    });
    expect(created.id).toBe('c-hit');
    expect(created.text).toBe('reply');
    expect(created.parentId).toBe('p-hit');
    expect(sql.queries).toHaveLength(2);
    expect(sql.executes).toEqual([]);
  });

  it('create binds Uint8Array photo bytes', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: '',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    await store.create(row, JPEG);
    expect(sql.executes[0]?.params[4]).toEqual(JPEG.bytes);
    expect(sql.executes[0]?.params[5]).toBe('image/jpeg');
    expect(sql.executes[0]?.params[14]).toBe(forumContentFingerprint('', JPEG.bytes));
  });

  it('findLiveByAccountContent SQL matches account, parent, and content_fp', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    expect(await store.findLiveByAccountContent('acc', null, 'ab'.repeat(32))).toBeUndefined();
    expect(sql.queries[0]?.text).toMatch(/content_fp = \$3/);
    expect(sql.queries[0]?.text).toMatch(/\$2::uuid IS NULL AND parent_id IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/parent_id IS NOT DISTINCT FROM \$2/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at ASC, id ASC/);
    expect(sql.queries[0]?.params).toEqual(['acc', null, 'ab'.repeat(32)]);
  });

  it('create on 23505 returns the existing live row and unlinks the new video', async () => {
    const sql = new MockSql();
    const existingId = 'existing-id';
    sql.executeError = Object.assign(new Error('duplicate key'), { code: '23505' });
    sql.nextRows = [
      {
        id: existingId,
        account_id: 'acc',
        name: 'Ada',
        text: 'clip',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        video_content_type: 'video/mp4',
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
      },
    ];
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const created = await new PostgresMessageStore(sql).create(
      {
        id: 'm-new',
        accountId: 'acc',
        name: 'Ada',
        text: 'clip',
        createdAt: new Date(0),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      },
      undefined,
      { contentType: 'video/mp4', bytes: mp4 },
    );
    expect(created.id).toBe(existingId);
    await expect(
      readFile(videoFilePath(resolveMediaDir(), 'm-new', 'video/mp4')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('create on 23505 returns the row when getById finds the same id', async () => {
    const sql = new MockSql();
    sql.executeError = Object.assign(new Error('duplicate key'), { code: '23505' });
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
      },
    ];
    const created = await new PostgresMessageStore(sql).create({
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(0),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    expect(created.id).toBe('m1');
  });

  it('create on 23505 leaves the atomic extra-photo CTE unapplied', async () => {
    const sql = new MockSql();
    sql.executeError = Object.assign(new Error('duplicate key'), { code: '23505' });
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: true,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
      },
    ];
    const row: MessageRow = {
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: '',
      createdAt: new Date(0),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    const created = await new PostgresMessageStore(sql).create(row, JPEG, undefined, [JPEG2]);
    expect(created.id).toBe('m1');
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO message \(/);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO message_extra_photo/);
  });

  it('create on Bun errno 23505 returns the row when getById finds the same id', async () => {
    const sql = new MockSql();
    sql.executeError = Object.assign(new Error('duplicate key'), { errno: '23505' });
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
      },
    ];
    const created = await new PostgresMessageStore(sql).create({
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date(0),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    });
    expect(created.id).toBe('m1');
  });

  it('create on 23505 throws when the stored place differs', async () => {
    const sql = new MockSql();
    sql.executeError = Object.assign(new Error('duplicate key'), { code: '23505' });
    sql.nextRows = [
      {
        id: 'existing-id',
        account_id: 'acc',
        name: 'Ada',
        text: 'same',
        created_at: new Date(0),
        has_photo: true,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
        place_lat: 47.3,
        place_lng: 8.5,
        place_label: 'Stall',
      },
    ];
    await expect(
      new PostgresMessageStore(sql).create(
        {
          id: 'm-new',
          accountId: 'acc',
          name: 'Ada',
          text: 'same',
          createdAt: new Date(0),
          hasPhoto: true,
          place: { lat: 1, lng: 2, label: null, address: null },
          ...unsignedNostrDefaults(),
        },
        JPEG,
      ),
    ).rejects.toThrow('place conflicts with live media');
  });

  it('create on 23505 rethrows when findLiveByAccountContent misses', async () => {
    const sql = new MockSql();
    sql.executeError = Object.assign(new Error('duplicate key'), { code: '23505' });
    sql.nextRows = [];
    await expect(
      new PostgresMessageStore(sql).create(
        {
          id: 'm1',
          accountId: 'acc',
          name: 'Ada',
          text: '',
          createdAt: new Date(0),
          hasPhoto: true,
          ...unsignedNostrDefaults(),
        },
        JPEG,
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('create binds the nostrEvent object when present', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const nostrEvent = { id: 'evt', kind: 1 };
    const row: MessageRow = {
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'signed',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      nostrEvent,
    };
    await store.create(row);
    expect(typeof sql.executes[0]?.params[13]).not.toBe('string');
    expect(sql.executes[0]?.params[13]).toStrictEqual(nostrEvent);
  });

  it('create writes video bytes then binds video_content_type', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const row: MessageRow = {
      id: 'm-vid-pg',
      accountId: 'acc',
      name: 'Ada',
      text: 'clip',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const created = await store.create(row, undefined, { contentType: 'video/mp4', bytes: mp4 });
    expect(created.hasVideo).toBe(true);
    expect(sql.executes[0]?.params[6]).toBe('video/mp4');
  });

  it('create binds a video capture time', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const row: MessageRow = {
      id: 'm-vid-time',
      accountId: 'acc',
      name: 'Ada',
      text: 'clip',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const created = await store.create(row, undefined, {
      contentType: 'video/mp4',
      bytes: mp4,
      takenAt: '2020-01-01T00:00:00+00:00',
    });
    expect(created.videoTakenAt).toBe('2020-01-01T00:00:00+00:00');
    expect(sql.executes[0]?.params[21]).toBe('2020-01-01T00:00:00+00:00');
  });

  it('create binds text together with photo bytes', async () => {
    const sql = new MockSql();
    const row: MessageRow = {
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'hello with photo',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    await new PostgresMessageStore(sql).create(row, JPEG);
    expect(sql.executes[0]?.params[3]).toBe('hello with photo');
    expect(sql.executes[0]?.params[4]).toEqual(JPEG.bytes);
    expect(sql.executes[0]?.params[5]).toBe('image/jpeg');
  });

  it('create extras without photo 0 throws before insert', async () => {
    const sql = new MockSql();
    const row: MessageRow = {
      id: 'm-no-zero',
      accountId: 'acc',
      name: 'Ada',
      text: '',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    await expect(
      new PostgresMessageStore(sql).create(row, undefined, undefined, [JPEG2]),
    ).rejects.toThrow('extra photos require photo 0');
    expect(sql.executes).toEqual([]);
  });

  it('create binds extra photos inside the same statement as the message row', async () => {
    const sql = new MockSql();
    const row: MessageRow = {
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: '',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    await new PostgresMessageStore(sql).create(row, JPEG, undefined, [JPEG2]);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO message \(/);
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO message_extra_photo/);
    expect(sql.executes[0]?.text).toMatch(
      /\(\s*message_id, idx, photo, photo_content_type, photo_taken_at\s*\)/,
    );
    expect(sql.executes[0]?.params.slice(44, 47)).toEqual([JPEG2.bytes, JPEG2.contentType, null]);
  });

  it('create leaves no cleanup statement when the atomic extra-photo CTE fails', async () => {
    const extraError = new Error('extra insert boom');
    const sql = new MockSql();
    const execute = sql.execute.bind(sql);
    sql.execute = async (text: string, params: readonly unknown[] = []): Promise<void> => {
      await execute(text, params);
      if (/INSERT INTO message_extra_photo/.test(text)) {
        throw extraError;
      }
    };
    const row: MessageRow = {
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: '',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    await expect(new PostgresMessageStore(sql).create(row, JPEG, undefined, [JPEG2])).rejects.toBe(
      extraError,
    );
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO message_extra_photo/);
    expect(sql.queries).toEqual([]);
  });

  it('getPhoto maps a bytea row', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: JPEG.bytes, photo_content_type: 'image/jpeg' }];
    const store = new PostgresMessageStore(sql);
    const photo = await store.getPhoto('m1');
    expect(sql.queries[0]?.text).toMatch(
      /SELECT photo, photo_content_type, photo_taken_at FROM message WHERE id = \$1/,
    );
    expect(sql.queries[0]?.params).toEqual(['m1']);
    expect(photo).toEqual(JPEG);
  });

  it('maps sql capture times from text, arrays, and junk', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const base = {
      id: 'm1',
      account_id: 'acc',
      name: 'Ada',
      text: 'hi',
      created_at: new Date('2026-08-28T12:00:00.000Z'),
      has_photo: true,
      photo_count: 3,
      photo_taken_at: '2026-09-22T11:40:00',
    };
    sql.nextRows = [{ ...base, extra_photo_taken_ats: '["2026-09-22T11:41:00", 1]' }];
    expect((await store.listLatest(1))[0]?.photoTakenAts).toEqual([
      '2026-09-22T11:40:00',
      '2026-09-22T11:41:00',
      null,
    ]);
    sql.nextRows = [{ ...base, extra_photo_taken_ats: 'not-json' }];
    expect((await store.listLatest(1))[0]?.photoTakenAts).toEqual([
      '2026-09-22T11:40:00',
      null,
      null,
    ]);
    sql.nextRows = [{ ...base, extra_photo_taken_ats: '{"a":1}' }];
    expect((await store.listLatest(1))[0]?.photoTakenAts?.[1]).toBeNull();
    sql.nextRows = [{ ...base, extra_photo_taken_ats: 4 }];
    expect((await store.listLatest(1))[0]?.photoTakenAts?.[1]).toBeNull();
    sql.nextRows = [{ ...base, photo_count: 0, extra_photo_taken_ats: [] }];
    expect((await store.listLatest(1))[0]?.photoTakenAts).toEqual([]);
    sql.nextRows = [
      { ...base, photo_count: 2, photo_taken_at: null, extra_photo_taken_ats: [null] },
    ];
    expect((await store.listLatest(1))[0]?.photoTakenAts).toEqual([null, null]);
    sql.nextRows = [
      {
        ...base,
        photo_count: 2,
        photo_taken_at: null,
        extra_photo_taken_ats: ['2026-09-22T11:41:00'],
      },
    ];
    expect((await store.listLatest(1))[0]?.photoTakenAts).toEqual([null, '2026-09-22T11:41:00']);
    sql.nextRows = [{ ...base, video_taken_at: '2020-01-01T00:00:00+00:00' }];
    expect((await store.listLatest(1))[0]?.videoTakenAt).toBe('2020-01-01T00:00:00+00:00');
    sql.nextRows = [{ ...base, video_taken_at: '' }];
    expect((await store.listLatest(1))[0]?.videoTakenAt).toBeUndefined();
  });

  it('getPhoto keeps a stored civil capture time', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        photo: JPEG.bytes,
        photo_content_type: 'image/jpeg',
        photo_taken_at: '2026-09-22T11:40:00+08:00',
      },
    ];
    const photo = await new PostgresMessageStore(sql).getPhoto('m1');
    expect(photo).toEqual({ ...JPEG, takenAt: '2026-09-22T11:40:00+08:00' });
  });

  it('getPhoto maps a number[] bytea payload', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: [0xff, 0xd8, 0xff, 0xd9], photo_content_type: 'image/jpeg' }];
    const photo = await new PostgresMessageStore(sql).getPhoto('m1');
    expect(photo).toEqual(JPEG);
  });

  it('getPhoto returns null for an empty result', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    expect(await new PostgresMessageStore(sql).getPhoto('missing')).toBeNull();
  });

  it('getPhoto returns null when photo is null', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: null, photo_content_type: null }];
    expect(await new PostgresMessageStore(sql).getPhoto('m1')).toBeNull();
  });

  it('getPhoto returns null when content type is missing', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: JPEG.bytes, photo_content_type: null }];
    expect(await new PostgresMessageStore(sql).getPhoto('m1')).toBeNull();
  });

  it('getPhoto returns null for an unrecognized content type', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: JPEG.bytes, photo_content_type: 'image/gif' }];
    expect(await new PostgresMessageStore(sql).getPhoto('m1')).toBeNull();
  });

  it('getExtraPhoto returns null outside 1–9 and when the row is empty or null', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.getExtraPhoto('m1', 0)).toBeNull();
    expect(await store.getExtraPhoto('m1', 10)).toBeNull();
    expect(sql.queries).toEqual([]);
    sql.nextRows = [];
    expect(await store.getExtraPhoto('m1', 1)).toBeNull();
    sql.nextRows = [{ photo: null, photo_content_type: 'image/jpeg' }];
    expect(await store.getExtraPhoto('m1', 1)).toBeNull();
    sql.nextRows = [{ photo: JPEG2.bytes, photo_content_type: null }];
    expect(await store.getExtraPhoto('m1', 1)).toBeNull();
  });

  it('getExtraPhoto maps a bytea row', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: JPEG2.bytes, photo_content_type: 'image/jpeg' }];
    const store = new PostgresMessageStore(sql);
    const photo = await store.getExtraPhoto('m1', 1);
    expect(sql.queries[0]?.text).toMatch(
      /SELECT photo, photo_content_type, photo_taken_at FROM message_extra_photo WHERE message_id = \$1 AND idx = \$2/,
    );
    expect(sql.queries[0]?.params).toEqual(['m1', 1]);
    expect(photo).toEqual(JPEG2);
  });

  it('getExtraPhoto and listExtraPhotos keep a stored civil capture time', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        photo: JPEG2.bytes,
        photo_content_type: 'image/jpeg',
        photo_taken_at: '2026-09-22T11:40:00',
      },
    ];
    const store = new PostgresMessageStore(sql);
    expect(await store.getExtraPhoto('m1', 1)).toEqual({
      ...JPEG2,
      takenAt: '2026-09-22T11:40:00',
    });
    sql.nextRows = [
      {
        idx: 1,
        photo: JPEG2.bytes,
        photo_content_type: 'image/jpeg',
        photo_taken_at: '2026-09-22T11:41:00',
      },
    ];
    expect(await store.listExtraPhotos('m1')).toEqual([
      { ...JPEG2, takenAt: '2026-09-22T11:41:00' },
    ]);
  });

  it('getExtraPhoto maps a number[] bytea payload', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: [0xff, 0xd8, 0xff, 0x00], photo_content_type: 'image/jpeg' }];
    const photo = await new PostgresMessageStore(sql).getExtraPhoto('m1', 1);
    expect(photo).toEqual(JPEG2);
  });

  it('listExtraPhotos maps extra rows in idx order', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ idx: 1, photo: JPEG2.bytes, photo_content_type: 'image/jpeg' }];
    const listed = await new PostgresMessageStore(sql).listExtraPhotos('m1');
    expect(sql.queries[0]?.text).toMatch(
      /SELECT idx, photo, photo_content_type, photo_taken_at FROM message_extra_photo WHERE message_id = \$1 ORDER BY idx ASC/,
    );
    expect(sql.queries[0]?.params).toEqual(['m1']);
    expect(listed).toEqual([JPEG2]);
  });

  it('listExtraPhotos skips null bytes, missing type, and unrecognized type', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      { idx: 1, photo: null, photo_content_type: 'image/jpeg' },
      { idx: 2, photo: JPEG2.bytes, photo_content_type: null },
      { idx: 3, photo: JPEG2.bytes, photo_content_type: 'image/gif' },
      { idx: 4, photo: JPEG2.bytes, photo_content_type: 'image/jpeg' },
    ];
    expect(await new PostgresMessageStore(sql).listExtraPhotos('m1')).toEqual([JPEG2]);
  });

  it('getPhotoContentTypes reads photo 0 and the extras in one statement without bytes', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      { idx: 0, photo_content_type: 'image/png' },
      { idx: '1', photo_content_type: 'image/jpeg' },
      { idx: 2, photo_content_type: 'image/gif' },
      { idx: 3, photo_content_type: 'image/webp' },
    ];
    const store = new PostgresMessageStore(sql);
    // The gif at idx 2 is left out; the webp keeps its stored idx 3.
    expect(await store.getPhotoContentTypes('m1')).toEqual({
      photo: 'image/png',
      extras: [
        { index: 1, contentType: 'image/jpeg' },
        { index: 3, contentType: 'image/webp' },
      ],
    });
    expect(sql.queries).toHaveLength(1);
    const text = sql.queries[0]!.text;
    expect(text).toMatch(/SELECT 0 AS idx, photo_content_type FROM message\s/);
    expect(text).toMatch(/UNION ALL\s+SELECT idx, photo_content_type FROM message_extra_photo/);
    expect(text).toMatch(/ORDER BY idx ASC/);
    // No bytea column is selected: `photo` appears only in null checks.
    expect(text.replace(/photo IS NOT NULL/g, '')).not.toMatch(/\bphoto\b(?!_)/);
    expect(sql.queries[0]?.params).toEqual(['m1']);
    sql.nextRows = [{ idx: 0, photo_content_type: 'image/gif' }];
    expect(await store.getPhotoContentTypes('m1')).toEqual({ photo: null, extras: [] });
    // An unrecognized photo 0 does not take the valid extras with it.
    sql.nextRows = [
      { idx: 0, photo_content_type: 'image/gif' },
      { idx: 1, photo_content_type: 'image/webp' },
    ];
    expect(await store.getPhotoContentTypes('m1')).toEqual({
      photo: null,
      extras: [{ index: 1, contentType: 'image/webp' }],
    });
    // An unrecognized still at idx 1 leaves no extra at idx 1.
    sql.nextRows = [
      { idx: 0, photo_content_type: 'image/png' },
      { idx: 1, photo_content_type: 'image/gif' },
      { idx: 2, photo_content_type: 'image/jpeg' },
    ];
    expect(await store.getPhotoContentTypes('m1')).toEqual({
      photo: 'image/png',
      extras: [{ index: 2, contentType: 'image/jpeg' }],
    });
  });

  it('getPhotoSet reads photo 0 and the extras with their bytes in one statement', async () => {
    const sql = new MockSql();
    const png: ForumPhoto = { contentType: 'image/png', bytes: new Uint8Array([1, 2]) };
    sql.nextRows = [
      { idx: 0, photo: png.bytes, photo_content_type: 'image/png', photo_taken_at: null },
      {
        idx: '1',
        photo: [0xff, 0xd8, 0xff, 0x00],
        photo_content_type: 'image/jpeg',
        photo_taken_at: '2026-09-22T11:41:00',
      },
      { idx: 2, photo: JPEG2.bytes, photo_content_type: 'image/gif' },
      { idx: 3, photo: new Uint8Array([3]), photo_content_type: 'image/webp' },
    ];
    const store = new PostgresMessageStore(sql);
    // The gif at idx 2 is left out; the webp keeps its stored idx 3.
    expect(await store.getPhotoSet('m1')).toEqual({
      photo: png,
      extras: [
        { index: 1, photo: { ...JPEG2, takenAt: '2026-09-22T11:41:00' } },
        { index: 3, photo: { contentType: 'image/webp', bytes: new Uint8Array([3]) } },
      ],
    });
    expect(sql.queries).toHaveLength(1);
    const text = sql.queries[0]!.text;
    expect(text).toMatch(
      /SELECT 0 AS idx, photo, photo_content_type, photo_taken_at FROM message\s+WHERE id = \$1 AND photo IS NOT NULL AND photo_content_type IS NOT NULL/,
    );
    expect(text).toMatch(
      /UNION ALL\s+SELECT idx, photo, photo_content_type, photo_taken_at FROM message_extra_photo\s+WHERE message_id = \$1 AND photo IS NOT NULL AND photo_content_type IS NOT NULL/,
    );
    expect(text).toMatch(/ORDER BY idx ASC/);
    expect(sql.queries[0]?.params).toEqual(['m1']);
    // An unrecognized type for photo 0 is left out, like getPhoto does.
    sql.nextRows = [{ idx: 0, photo: png.bytes, photo_content_type: 'image/gif' }];
    expect(await store.getPhotoSet('m1')).toEqual({ photo: null, extras: [] });
    // ...without taking the valid extras with it.
    sql.nextRows = [
      { idx: 0, photo: png.bytes, photo_content_type: 'image/gif' },
      { idx: 1, photo: JPEG2.bytes, photo_content_type: 'image/jpeg' },
    ];
    expect(await store.getPhotoSet('m1')).toEqual({
      photo: null,
      extras: [{ index: 1, photo: JPEG2 }],
    });
    sql.nextRows = [];
    expect(await store.getPhotoSet('m1')).toEqual({ photo: null, extras: [] });
  });

  it('getExtraPhoto returns null for an unrecognized content type', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ photo: JPEG2.bytes, photo_content_type: 'image/gif' }];
    expect(await new PostgresMessageStore(sql).getExtraPhoto('m1', 1)).toBeNull();
  });

  it('propagates list query errors', async () => {
    const sql = new MockSql();
    sql.queryError = new Error('list boom');
    await expect(new PostgresMessageStore(sql).listLatest(10)).rejects.toThrow('list boom');
  });

  it('listFeed SQL filters by mode and never selects photo bytes', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    const staff = new Set(['staff-1']);
    const timeCursor = { k: 't' as const, c: new Date('2026-08-01T00:00:00.000Z'), i: 'm1' };
    const satsCursor = {
      k: 's' as const,
      s: 21,
      c: new Date('2026-08-01T00:00:00.000Z'),
      i: 'm1',
    };
    await store.listFeed({ limit: 10, mode: 'all', cursor: null, staffAccountIds: staff });
    await store.listFeed({ limit: 10, mode: 'all', cursor: timeCursor, staffAccountIds: staff });
    await store.listFeed({ limit: 10, mode: 'unpaid', cursor: null, staffAccountIds: staff });
    await store.listFeed({
      limit: 10,
      mode: 'unpaid',
      cursor: timeCursor,
      staffAccountIds: staff,
    });
    await store.listFeed({ limit: 10, mode: 'active', cursor: null, staffAccountIds: staff });
    await store.listFeed({
      limit: 10,
      mode: 'active',
      cursor: timeCursor,
      staffAccountIds: staff,
    });
    await store.listFeed({ limit: 10, mode: 'popular', cursor: null, staffAccountIds: staff });
    await store.listFeed({
      limit: 10,
      mode: 'popular',
      cursor: satsCursor,
      staffAccountIds: staff,
    });
    expect(sql.queries).toHaveLength(8);
    for (const query of sql.queries) {
      expect(query.text).toMatch(/parent_id IS NULL/);
      expect(query.text).toMatch(/deleted_at IS NULL/);
      expect(query.text).toContain('message.photo IS NULL');
      expect(query.text).toContain('lower(trim(message.text)) = lower(trim(account.name))');
      expect(query.text).toContain('lower(trim(message.name))');
      expect(query.text).not.toMatch(/SELECT[^;]*\bphoto\b(?!\s+IS\s+(?:NOT\s+)?NULL)/i);
    }
    const active = sql.queries.filter((query) => query.text.includes('ANY('));
    expect(active).toHaveLength(2);
    expect(active[0]?.text).toMatch(
      /sats > 0 OR \(account_id::text = ANY\(\$.*\) AND goal_sats IS NULL AND goal_currency IS NULL\)/,
    );
    expect(active[0]?.text).not.toMatch(/COALESCE\(goal_sats, 0\) > 0/);
    expect(active[0]?.params).toEqual([10, '{"staff-1"}']);
    expect(active[1]?.params.slice(0, 2)).toEqual([10, '{"staff-1"}']);
    const popular = sql.queries.filter((query) => query.text.includes('sats DESC'));
    expect(popular).toHaveLength(2);
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
        reply_count: null,
      },
    ];
    const mapped = await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: staff,
    });
    expect(mapped[0]?.id).toBe('m1');
    expect(mapped[0]?.replyCount).toBe(0);
  });

  it('listFeed SQL reads pinned rows in batches of 200 and keeps those in the country', async () => {
    const sql = new MockSql();
    const at = new Date('2026-08-10T00:00:00.000Z');
    const row = (id: string, lat: number | string, lng: number | string, sats = 0) => ({
      id,
      account_id: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      created_at: at,
      has_photo: false,
      event_id: null,
      nostr_publish_state: 'pending',
      sats,
      place_lat: lat,
      place_lng: lng,
      place_label: null,
      reply_count: 0,
    });
    // A full batch of 199 Kenyan pins and one in Manila, then a short batch with Cebu.
    const kenya = Array.from({ length: 199 }, (_, index) => row(`ke-${index}`, -1.2921, 36.8219));
    sql.queryQueue = [
      [row('manila', '14.5995', '120.9842'), ...kenya],
      [row('sea', 30, -40), row('cebu', 10.293, 123.902)],
    ];
    const store = new PostgresMessageStore(sql);
    const staff = new Set<string>();
    const page = await store.listFeed({
      limit: 2,
      mode: 'all',
      cursor: null,
      staffAccountIds: staff,
      hashtag: '21GiftsShop',
      country: 'PH',
    });
    expect(page.map((item) => item.id)).toEqual(['manila', 'cebu']);
    expect(sql.queries).toHaveLength(2);
    expect(sql.queries[0]?.text).toMatch(/place_lat IS NOT NULL AND place_lng IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/text ~\*/);
    expect(sql.queries[0]?.params).toEqual([200, '#21giftsshop([^a-z0-9_]|$)']);
    // The second batch continues after the last row of the first one.
    expect(sql.queries[1]?.text).toMatch(/\(created_at, id\) < \(\$3, \$4\)/);
    expect(sql.queries[1]?.params.slice(2)).toEqual([at, 'ke-198']);

    // A page that fills inside a batch stops reading.
    sql.queryQueue = [[row('nairobi', -1.2921, 36.8219, 7), row('lamu', -2.27, 40.9, 5)]];
    const before = sql.queries.length;
    const popular = await store.listFeed({
      limit: 1,
      mode: 'popular',
      cursor: null,
      staffAccountIds: staff,
      country: 'KE',
    });
    expect(popular.map((item) => item.id)).toEqual(['nairobi']);
    expect(sql.queries).toHaveLength(before + 1);

    // A popular batch continues with the sats of its last row; an empty batch ends the page.
    const manilaSats = Array.from({ length: 200 }, (_, index) =>
      row(`ph-${index}`, 14.5995, 120.9842, 5),
    );
    sql.queryQueue = [manilaSats, []];
    expect(
      await store.listFeed({
        limit: 2,
        mode: 'popular',
        cursor: null,
        staffAccountIds: staff,
        country: 'KE',
      }),
    ).toEqual([]);
    const last = sql.queries[sql.queries.length - 1];
    expect(last?.text).toMatch(/\(sats, created_at, id\) < \(\$2, \$3, \$4\)/);
    expect(last?.params.slice(1)).toEqual([5, at, 'ph-199']);

    sql.queryQueue = [[row('unpinned', '', '')]];
    expect(
      await store.listFeed({
        limit: 2,
        mode: 'all',
        cursor: null,
        staffAccountIds: staff,
        country: 'PH',
      }),
    ).toEqual([]);
    await store.listFeed({
      limit: 2,
      mode: 'all',
      cursor: null,
      staffAccountIds: staff,
      country: '',
    });
    const plain = sql.queries[sql.queries.length - 1];
    expect(plain?.text).not.toMatch(/place_lat IS NOT NULL/);
    expect(plain?.params).toEqual([2]);
  });

  it('listFeed SQL filters by hashtag token', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    const staff = new Set(['staff-1']);
    await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: staff,
      hashtag: '21GiftsShop',
    });
    await store.listFeed({
      limit: 10,
      mode: 'unpaid',
      cursor: null,
      staffAccountIds: staff,
      hashtag: '21GiftsShop',
    });
    await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: staff,
    });
    await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: null,
      staffAccountIds: staff,
      hashtag: '',
    });
    const tagged = sql.queries[0];
    expect(tagged?.text).toMatch(/text ~\*/);
    expect(tagged?.text).toMatch(/parent_id IS NULL/);
    expect(tagged?.params).toContain('#21giftsshop([^a-z0-9_]|$)');
    const unpaidTagged = sql.queries[1];
    expect(unpaidTagged?.text).toMatch(/sats = 0/);
    expect(unpaidTagged?.text).toMatch(/text ~\*/);
    expect(unpaidTagged?.params).toContain('#21giftsshop([^a-z0-9_]|$)');
    expect(sql.queries[2]?.text).not.toMatch(/text ~\*/);
    expect(sql.queries[3]?.text).not.toMatch(/text ~\*/);
  });

  it('propagates listFeed query errors', async () => {
    const sql = new MockSql();
    sql.queryError = new Error('feed boom');
    await expect(
      new PostgresMessageStore(sql).listFeed({
        limit: 10,
        mode: 'all',
        cursor: null,
        staffAccountIds: new Set(),
      }),
    ).rejects.toThrow('feed boom');
  });

  it('getByIds reads every id in one statement with a uuid array literal', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.getByIds([])).toEqual([]);
    expect(sql.queries).toHaveLength(0);
    sql.nextRows = [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
      },
    ];
    const rows = await store.getByIds([
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ]);
    expect(rows.map((row) => row.text)).toEqual(['hi']);
    expect(sql.queries).toHaveLength(1);
    expect(sql.queries[0]?.text).toContain('WHERE id = ANY($1::uuid[])');
    expect(sql.queries[0]?.text).toMatch(/received_fiat_php::text AS received_fiat_php/);
    expect(sql.queries[0]?.params).toEqual([
      '{"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"}',
    ]);
  });

  it('getById maps a row and claim SQL runs', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
        mentions: [{ accountId: 'acc', username: 'ada' }],
      },
    ];
    const store = new PostgresMessageStore(sql);
    expect((await store.getById('m1'))?.mentions).toEqual([{ accountId: 'acc', username: 'ada' }]);
    expect(sql.queries[0]?.text).toMatch(/received_sats/);
    expect(sql.queries[0]?.text).toMatch(/received_fiat_php::text AS received_fiat_php/);
    sql.nextRows = [];
    expect(await store.getById('missing')).toBeUndefined();
    sql.nextRows = [
      {
        id: 'm2',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: '2026-08-28T00:00:00.000Z',
        has_photo: false,
        claimed_until: new Date('2026-08-28T00:01:00.000Z'),
        nostr_first_attempt_at: '2026-08-28T00:00:30.000Z',
        nostr_publish_state: 'weird',
      },
    ];
    const mapped = await store.getById('m2');
    expect(mapped?.nostrPublishState).toBe('pending');
    sql.nextRows = [
      {
        id: 'm-skipped',
        account_id: 'acc',
        name: 'Ada',
        text: '',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'skipped',
        sats: 21,
      },
    ];
    expect((await store.getById('m-skipped'))?.nostrPublishState).toBe('skipped');
    sql.nextRows = [
      {
        id: 'm-fiat',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 1000,
        fiat_usd: '1.00',
        fiat_chf: '0.80',
        fiat_eur: '0.90',
        fiat_php: '50.00',
      },
    ];
    const priced = await store.getById('m-fiat');
    expect(priced?.amountUsd).toBe('1.00');
    expect(priced?.amountChf).toBe('0.80');
    expect(priced?.amountEur).toBe('0.90');
    expect(priced?.amountPhp).toBe('50.00');
    expect(priced?.receivedSats).toBe(0);
    sql.nextRows = [
      {
        id: 'm-received',
        account_id: 'acc',
        name: 'Ada',
        text: 're',
        created_at: new Date(0),
        has_photo: false,
        parent_id: 'm-fiat',
        nostr_publish_state: 'pending',
        sats: 21000,
        received_sats: '100',
        received_fiat_usd: '0.10',
        received_fiat_chf: '0.08',
        received_fiat_eur: '0.09',
        received_fiat_php: '5.00',
      },
    ];
    const received = await store.getById('m-received');
    expect(received?.sats).toBe(21000);
    expect(received?.receivedSats).toBe(100);
    expect(received?.receivedAmountUsd).toBe('0.10');
    expect(received?.receivedAmountChf).toBe('0.08');
    expect(received?.receivedAmountEur).toBe('0.09');
    expect(received?.receivedAmountPhp).toBe('5.00');
    expect(mapped?.claimedUntil).toBe(Date.parse('2026-08-28T00:01:00.000Z'));
    sql.nextRows = [];
    expect(await store.claimUnsigned(5, 1_000, 60_000)).toEqual([]);
    expect(await store.claimUnpublished(5, 1_000, 60_000)).toEqual([]);
    expect(sql.queries.some((q) => /claimed_until <= \$2/.test(q.text))).toBe(true);
    const nostrEvent = { id: 'x' };
    expect(await store.updateSignedEvent('m1', 'ee'.repeat(32), nostrEvent)).toBe(false);
    expect(typeof sql.queries.at(-1)?.params[2]).not.toBe('string');
    expect(sql.queries.at(-1)?.params[2]).toStrictEqual(nostrEvent);
    await store.updatePublishState('m1', 'published', 'public');
    await store.addSats('m1', 7, null);
    expect(sql.executes.some((e) => e.text.includes('sats = sats +'))).toBe(true);
    await store.addSats('m1', 7, { usd: '1.00', chf: null, eur: '0.90', php: null });
    expect(sql.executes.at(-1)?.params).toEqual(['m1', 7, '1.00', null, '0.90', null]);
    await store.addReceivedSats('m1', 7, { usd: '1.00', chf: null, eur: '0.90', php: null });
    expect(sql.executes.at(-1)?.text).toMatch(/received_sats = received_sats \+/);
    expect(sql.executes.at(-1)?.params).toEqual(['m1', 7, '1.00', null, '0.90', null]);
  });

  it('getById maps deleted_at Date and ISO string', async () => {
    const sql = new MockSql();
    const deletedAtDate = new Date('2026-09-01T12:00:00.000Z');
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
        deleted_at: deletedAtDate,
        deleted_by: 'staff-acc',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const mappedDate = await store.getById('m1');
    expect(mappedDate?.deletedAt?.getTime()).toBe(deletedAtDate.getTime());
    expect(mappedDate?.deletedBy).toBe('staff-acc');

    const deletedAtIso = '2026-09-02T00:00:00.000Z';
    sql.nextRows = [
      {
        id: 'm2',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        event_id: null,
        nostr_publish_state: 'pending',
        sats: 0,
        deleted_at: deletedAtIso,
      },
    ];
    const mappedIso = await store.getById('m2');
    expect(mappedIso?.deletedAt?.getTime()).toBe(Date.parse(deletedAtIso));
    expect(mappedIso?.deletedBy).toBeNull();
  });

  it('deleteById issues one CTE query for receipts, invoices, and rows', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      { id: 'm1', video_content_type: 'video/mp4' },
      { id: 'm1-child', video_content_type: null },
    ];
    expect(await new PostgresMessageStore(sql).deleteById('m1')).toBe(true);
    expect(sql.executes).toEqual([]);
    expect(sql.queries).toHaveLength(1);
    const text = sql.queries[0]?.text ?? '';
    expect(text).toMatch(/WITH/);
    expect(text).toMatch(/DELETE FROM nostr_zap_receipt/);
    expect(text).toMatch(/DELETE FROM message_invoice/);
    expect(text).toMatch(/DELETE FROM message/);
    expect(text).not.toMatch(/nostr_zap_payment/);
    expect(text).toMatch(/OR parent_id IN \(SELECT id FROM root\)/);
    expect(text).toMatch(/goal_repayable IS TRUE AND sats > 0/);
    expect(text).toMatch(/FOR UPDATE/);
    expect(sql.queries[0]?.params).toEqual(['m1']);
  });

  it('markDeleted with expectedSats compares sats in the same statement', async () => {
    const sql = new MockSql();
    const at = new Date('2026-10-01T00:00:00.000Z');
    sql.nextRows = [{ id: 'm1' }];
    expect(await new PostgresMessageStore(sql).markDeleted('m1', at, 'staff', 5)).toBe(true);
    const text = sql.queries[0]?.text ?? '';
    expect(text).toMatch(/sats = \$4/);
    expect(text).toMatch(/EXISTS \(SELECT 1 FROM held\)/);
    expect(sql.queries[0]?.params).toEqual(['m1', at, 'staff', 5]);
    const moved = new MockSql();
    moved.nextRows = [];
    expect(await new PostgresMessageStore(moved).markDeleted('m1', at, 'staff', 5)).toBe(false);
  });

  it('deleteById returns false when the CTE finds no rows', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    expect(await new PostgresMessageStore(sql).deleteById('missing')).toBe(false);
    expect(sql.executes).toEqual([]);
    expect(sql.queries).toHaveLength(1);
    expect(sql.queries[0]?.text).toMatch(/WITH/);
  });

  it('deleteById locks then checks shop identity inside one transaction', async () => {
    const sql = new MockSql();
    sql.transaction = async <T>(run: (tx: SqlClient) => Promise<T>): Promise<T> => run(sql);
    sql.queryQueue = [
      [{ goal_repayable: false, sats: 0 }],
      [],
      [{ id: 'm1', video_content_type: null }],
    ];
    expect(await new PostgresMessageStore(sql).deleteById('m1')).toBe(true);
    expect(sql.queries[0]?.text).toMatch(/FOR UPDATE/);
    expect(sql.queries[1]?.text).toMatch(/FROM shop_identity/);
    expect(sql.queries[2]?.text).toMatch(/DELETE FROM message/);

    const protectedSql = new MockSql();
    protectedSql.transaction = async <T>(run: (tx: SqlClient) => Promise<T>): Promise<T> =>
      run(protectedSql);
    protectedSql.queryQueue = [[{ goal_repayable: false, sats: 0 }], [{ found: 1 }]];
    expect(await new PostgresMessageStore(protectedSql).deleteById('m1')).toBe(false);
    expect(protectedSql.queries).toHaveLength(2);
  });

  it('markDeleted issues an UPDATE CTE and returns false when missing', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'm1' }];
    const at = new Date('2026-09-01T12:00:00.000Z');
    expect(await new PostgresMessageStore(sql).markDeleted('m1', at, 'staff')).toBe(true);
    expect(sql.executes).toEqual([]);
    expect(sql.queries).toHaveLength(1);
    const text = sql.queries[0]?.text ?? '';
    expect(text).toMatch(/UPDATE message SET deleted_at = \$2, deleted_by = \$3/);
    expect(text).toMatch(/deleted_at IS NULL AND \(id = \$1 OR parent_id = \$1\)/);
    expect(text).not.toMatch(/DELETE FROM message/);
    expect(sql.queries[0]?.params).toEqual(['m1', at, 'staff']);

    const missing = new MockSql();
    missing.nextRows = [];
    expect(await new PostgresMessageStore(missing).markDeleted('gone', at, 'staff')).toBe(false);
  });

  it('markUndeleted issues an UPDATE CTE and returns false when missing', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'm1' }];
    expect(await new PostgresMessageStore(sql).markUndeleted('m1')).toBe(true);
    expect(sql.executes).toEqual([]);
    expect(sql.queries).toHaveLength(1);
    const text = sql.queries[0]?.text ?? '';
    expect(text).toMatch(/WITH target AS \(/);
    expect(text).toMatch(/SELECT id, deleted_at, deleted_by FROM message WHERE id = \$1/);
    expect(text).toMatch(/UPDATE message m/);
    expect(text).toMatch(/SET deleted_at = NULL, deleted_by = NULL/);
    expect(text).toMatch(/t\.deleted_at IS NOT NULL/);
    expect(text).toMatch(/m\.parent_id = t\.id/);
    expect(text).toMatch(/m\.deleted_at IS NOT DISTINCT FROM t\.deleted_at/);
    expect(text).toMatch(/m\.deleted_by IS NOT DISTINCT FROM t\.deleted_by/);
    expect(text).toMatch(/SELECT id FROM target/);
    expect(text).not.toMatch(/DELETE FROM message/);
    expect(sql.queries[0]?.params).toEqual(['m1']);

    const missing = new MockSql();
    missing.nextRows = [];
    expect(await new PostgresMessageStore(missing).markUndeleted('gone')).toBe(false);
  });

  it('setPlace issues an UPDATE of the eight place columns and returns false when missing', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'm1' }];
    const pin = { lat: 47.3, lng: 8.5, label: 'Stall', address: null };
    expect(await new PostgresMessageStore(sql).setPlace('m1', pin)).toBe(true);
    expect(sql.executes).toEqual([]);
    expect(sql.queries).toHaveLength(1);
    const text = sql.queries[0]?.text ?? '';
    expect(text).toMatch(
      /UPDATE message SET place_lat = \$2, place_lng = \$3, place_label = \$4,\s+place_street = \$5, place_house_number = \$6, place_postal_code = \$7,\s+place_city = \$8, place_country = \$9\s+WHERE id = \$1/,
    );
    expect(text).toMatch(/deleted_at IS NULL/);
    expect(text).toMatch(/RETURNING id/);
    expect(sql.queries[0]?.params).toEqual([
      'm1',
      47.3,
      8.5,
      'Stall',
      null,
      null,
      null,
      null,
      null,
    ]);

    expect(await new PostgresMessageStore(sql).setPlace('m1', null)).toBe(true);
    expect(sql.queries[1]?.params).toEqual(['m1', null, null, null, null, null, null, null, null]);

    const missing = new MockSql();
    missing.nextRows = [];
    expect(await new PostgresMessageStore(missing).setPlace('gone', pin)).toBe(false);
  });

  it('setPlace binds lat, lng, label and null address columns when address is null', async () => {
    const pin = { lat: 47.3, lng: 8.5, label: 'Stall', address: null };
    const sql = new MockSql();
    sql.nextRows = [{ id: 'm1' }];
    expect(await new PostgresMessageStore(sql).setPlace('m1', pin)).toBe(true);
    expect(sql.queries[0]?.params).toEqual([
      'm1',
      47.3,
      8.5,
      'Stall',
      null,
      null,
      null,
      null,
      null,
    ]);

    const withEdit = new MockSql();
    withEdit.nextRows = [{ id: 'm1' }];
    expect(
      await new PostgresMessageStore(withEdit).setPlace('m1', pin, {
        id: 'e-place',
        messageId: 'm1',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'place',
        before: null,
        after: pin,
      }),
    ).toBe(true);
    expect(withEdit.queries[0]?.params.slice(1, 9)).toEqual([
      47.3,
      8.5,
      'Stall',
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('setPlace binds the five address columns when the pin has an address', async () => {
    const address = {
      street: 'Bahnhofstrasse',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    };
    const pin = { lat: 47.3, lng: 8.5, label: 'Stall', address };
    const sql = new MockSql();
    sql.nextRows = [{ id: 'm1' }];
    expect(await new PostgresMessageStore(sql).setPlace('m1', pin)).toBe(true);
    expect(sql.queries[0]?.params).toEqual([
      'm1',
      47.3,
      8.5,
      'Stall',
      'Bahnhofstrasse',
      '1',
      '8001',
      'Zürich',
      'CH',
    ]);

    const withEdit = new MockSql();
    withEdit.nextRows = [{ id: 'm1' }];
    expect(
      await new PostgresMessageStore(withEdit).setPlace('m1', pin, {
        id: 'e-place',
        messageId: 'm1',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'place',
        before: null,
        after: pin,
      }),
    ).toBe(true);
    expect(withEdit.queries[0]?.params.slice(1, 9)).toEqual([
      47.3,
      8.5,
      'Stall',
      'Bahnhofstrasse',
      '1',
      '8001',
      'Zürich',
      'CH',
    ]);
  });

  it('setShopAccount updates only shop_account_id and returns false when missing', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'm1' }];
    const account = { id: 'shop-acc', username: 'ada', name: 'Ada' };
    expect(await new PostgresMessageStore(sql).setShopAccount('m1', account)).toBe(true);
    expect(sql.executes).toEqual([]);
    expect(sql.queries).toHaveLength(1);
    const text = sql.queries[0]?.text ?? '';
    expect(text).toMatch(/UPDATE message SET shop_account_id = \$2 WHERE id = \$1/);
    expect(text).toMatch(/deleted_at IS NULL/);
    expect(text).toMatch(/RETURNING id/);
    expect(text).not.toMatch(/place_lat/);
    expect(sql.queries[0]?.params).toEqual(['m1', 'shop-acc']);

    expect(await new PostgresMessageStore(sql).setShopAccount('m1', null)).toBe(true);
    expect(sql.queries[1]?.params).toEqual(['m1', null]);

    const missing = new MockSql();
    missing.nextRows = [];
    expect(await new PostgresMessageStore(missing).setShopAccount('gone', account)).toBe(false);
  });

  it('appendEdit inserts jsonb copies and listEdits maps rows newest-query order', async () => {
    const sql = new MockSql();
    const at = new Date('2026-08-02T00:00:00.000Z');
    await new PostgresMessageStore(sql).appendEdit({
      id: 'e1',
      messageId: 'm1',
      actorId: 'acc',
      createdAt: at,
      field: 'text',
      before: null,
      after: { lat: 1, lng: 2, label: null },
    });
    expect(sql.queries).toEqual([]);
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO message_edit/);
    expect(sql.executes[0]?.text).toMatch(/\$6::jsonb, \$7::jsonb/);
    expect(sql.executes[0]?.params).toEqual([
      'e1',
      'm1',
      'acc',
      at,
      'text',
      'null',
      JSON.stringify({ lat: 1, lng: 2, label: null }),
    ]);

    sql.nextRows = [
      {
        id: 'e2',
        message_id: 'm1',
        actor_id: 'acc',
        created_at: '2026-08-03T00:00:00.000Z',
        field: 'shop_account',
        before: '{"id":"s","username":"ada","name":"Ada"}',
        after: null,
      },
      {
        id: 'e3',
        message_id: 'm1',
        actor_id: 'acc',
        created_at: at,
        field: 'place',
        before: { lat: 1, lng: 2, label: 'Stall' },
        after: 'not-json',
      },
      {
        id: 'e4',
        message_id: 'm1',
        actor_id: 'acc',
        created_at: at,
        field: 'nope',
        before: 'plain',
        after: 4,
      },
      {
        id: 'e5',
        message_id: 'm1',
        actor_id: 'acc',
        created_at: at,
        field: 'text',
        before: '["#21GiftsShop"]',
        after: '"kept"',
      },
    ];
    const listed = await new PostgresMessageStore(sql).listEdits('m1');
    expect(sql.queries[0]?.text).toMatch(/FROM message_edit/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.params).toEqual(['m1']);
    expect(listed[0]).toMatchObject({
      id: 'e2',
      messageId: 'm1',
      field: 'shop_account',
      before: { id: 's', username: 'ada', name: 'Ada' },
      after: null,
    });
    expect(listed[0]?.createdAt.toISOString()).toBe('2026-08-03T00:00:00.000Z');
    expect(listed[1]).toMatchObject({
      field: 'place',
      before: { lat: 1, lng: 2, label: 'Stall' },
      after: 'not-json',
    });
    expect(listed[2]).toMatchObject({ field: 'text', before: 'plain', after: 4 });
    expect(listed[3]).toMatchObject({
      field: 'text',
      before: '["#21GiftsShop"]',
      after: 'kept',
    });
    const place = listed[1]?.before as { label: string };
    place.label = 'mutated';
    expect(sql.nextRows[1]).toMatchObject({ before: { lat: 1, lng: 2, label: 'Stall' } });

    const empty = new MockSql();
    empty.nextRows = [];
    expect(await new PostgresMessageStore(empty).listEdits('none')).toEqual([]);
  });

  it('list and claim SQL require deleted_at IS NULL', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    await store.listLatest(10);
    const emptyStaff = new Set<string>();
    const timeCursor = { k: 't' as const, c: new Date('2026-08-01T00:00:00.000Z'), i: 'm1' };
    const satsCursor = {
      k: 's' as const,
      s: 21,
      c: new Date('2026-08-01T00:00:00.000Z'),
      i: 'm1',
    };
    await store.listFeed({ limit: 10, mode: 'all', cursor: null, staffAccountIds: emptyStaff });
    await store.listFeed({
      limit: 10,
      mode: 'all',
      cursor: timeCursor,
      staffAccountIds: emptyStaff,
    });
    await store.listFeed({ limit: 10, mode: 'unpaid', cursor: null, staffAccountIds: emptyStaff });
    await store.listFeed({
      limit: 10,
      mode: 'unpaid',
      cursor: timeCursor,
      staffAccountIds: emptyStaff,
    });
    await store.listFeed({ limit: 10, mode: 'active', cursor: null, staffAccountIds: emptyStaff });
    await store.listFeed({
      limit: 10,
      mode: 'active',
      cursor: timeCursor,
      staffAccountIds: emptyStaff,
    });
    await store.listFeed({ limit: 10, mode: 'popular', cursor: null, staffAccountIds: emptyStaff });
    await store.listFeed({
      limit: 10,
      mode: 'popular',
      cursor: satsCursor,
      staffAccountIds: emptyStaff,
    });
    await store.listReplies('p1', 10);
    await store.countByAccount('acc');
    await store.listPostsByAccount('acc', 10);
    await store.listRepliesByAccount('acc', 10);
    await store.listPublishedEventIds(10);
    await store.listPendingSigned(10);
    await store.listSignedMissingPhoto(10);
    await store.listSignedMissingVideo(10);
    await store.listSignedMissingHashtags(10);
    await store.claimUnsigned(5, 1_000, 60_000);
    await store.claimUnpublished(5, 1_000, 60_000);
    for (const query of sql.queries) {
      expect(query.text).toMatch(/deleted_at IS NULL/);
    }
    const active = sql.queries.filter((query) => query.text.includes('ANY('));
    expect(active.some((query) => query.params[0] === 10 && query.params[1] === '{}')).toBe(true);
  });

  it('propagates create execute errors', async () => {
    const sql = new MockSql();
    sql.executeError = new Error('create boom');
    await expect(
      new PostgresMessageStore(sql).create({
        id: 'm1',
        accountId: 'acc',
        name: 'Ada',
        text: 'hi',
        createdAt: new Date(0),
        hasPhoto: false,
        ...unsignedNostrDefaults(),
      }),
    ).rejects.toThrow('create boom');
  });

  it('unlinks a written video when the insert fails', async () => {
    const sql = new MockSql();
    sql.executeError = new Error('create boom');
    const mp4 = new Uint8Array(32);
    mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await expect(
      new PostgresMessageStore(sql).create(
        {
          id: 'm-vid-fail',
          accountId: 'acc',
          name: 'Ada',
          text: 'clip',
          createdAt: new Date(0),
          hasPhoto: false,
          ...unsignedNostrDefaults(),
        },
        undefined,
        { contentType: 'video/mp4', bytes: mp4 },
      ),
    ).rejects.toThrow('create boom');
  });

  it('getByEventId SQL matches event_id and the same SELECT column list as getById', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: true,
        event_id: 'ee'.repeat(32),
        nostr_publish_state: 'pending',
        sats: 0,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const found = await store.getByEventId('ee'.repeat(32));
    expect(found?.id).toBe('m1');
    expect(found?.hasPhoto).toBe(true);
    expect(sql.queries[0]?.text).toMatch(/event_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/\(photo IS NOT NULL\) AS has_photo/);
    expect(sql.queries[0]?.text).toMatch(
      /nostr_event, claimed_until, nostr_first_attempt_at, nostr_publish_epoch, nostr_attempts/,
    );
    expect(sql.queries[0]?.text).not.toMatch(/SELECT[^;]*\bphoto\b(?!\s+IS\s+NOT\s+NULL)/i);
    sql.nextRows = [];
    expect(await store.getByEventId('missing')).toBeUndefined();
  });

  it('recordZapReceipt success inserts then adds sats', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ event_id: 'r1' }];
    const store = new PostgresMessageStore(sql);
    expect(await store.recordZapReceipt('r1', 'm1', 21, null)).toBe(true);
    expect(
      await store.recordZapReceipt('r2', 'm1', 21, {
        usd: '1.00',
        chf: null,
        eur: '0.90',
        php: null,
      }),
    ).toBe(true);
    expect(sql.queries[1]?.params.slice(3, 7)).toEqual(['1.00', null, '0.90', null]);
    expect(sql.queries[0]?.text).toMatch(/nostr_zap_receipt/);
    expect(sql.queries[0]?.text).toMatch(/ON CONFLICT/);
    expect(sql.queries[0]?.text).toMatch(/message\.sats \+ inserted\.sats/);
    expect(sql.queries[0]?.text).toMatch(
      /message\.parent_id IS NOT NULL THEN message\.received_sats \+ inserted\.sats/,
    );
    expect(sql.queries[0]?.text).toMatch(/message\.id = inserted\.message_id/);
    expect(sql.queries[0]?.text).not.toMatch(/gift_reply_id/);
    expect(sql.queries[0]?.text).toMatch(/goal_funded_at = CASE/);
    expect(sql.queries[0]?.text).toMatch(/message\.goal_repayable IS TRUE/);
    expect(sql.executes).toEqual([]);
  });

  it('funds a fiat ask in SQL from its collected currency, not from sats', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    await store.addSats('m1', 7, { usd: '1.00', chf: null, eur: null, php: null });
    const added = sql.executes[0]?.text ?? '';
    expect(added).toMatch(
      /WHEN message\.goal_currency IN \('USD','CHF','EUR','PHP'\) AND message\.goal_amount IS NOT NULL/,
    );
    expect(added).toContain(
      "WHEN 'USD' THEN COALESCE(message.fiat_usd, 0) + CASE WHEN $2::bigint = 0 THEN 0 ELSE COALESCE($3::numeric, 0) END",
    );
    expect(added).toContain(
      'ELSE COALESCE(message.fiat_php, 0) + CASE WHEN $2::bigint = 0 THEN 0 ELSE COALESCE($6::numeric, 0) END',
    );
    expect(added).toMatch(/>= ROUND\(message\.goal_amount, 2\)/);
    expect(added).toMatch(/ROUND\(message\.goal_amount, 2\) > 0/);
    expect(added).toContain(
      'ELSE message.goal_sats IS NOT NULL AND message.goal_sats > 0 AND message.sats + $2::bigint >= message.goal_sats',
    );
    expect(added).toMatch(/goal_funded_at IS NULL/);

    sql.nextRows = [{ event_id: 'r1' }];
    await store.recordZapReceipt('r1', 'm1', 7, {
      usd: null,
      chf: '0.90',
      eur: null,
      php: null,
    });
    const zap = sql.queries[0]?.text ?? '';
    expect(zap).toContain(
      "WHEN 'CHF' THEN COALESCE(message.fiat_chf, 0) + CASE WHEN inserted.sats = 0 THEN 0 ELSE COALESCE($5::numeric, 0) END",
    );
    expect(zap).toContain('AND message.sats + inserted.sats >= message.goal_sats');
  });

  it('addReceivedSats updates received columns and leaves sats', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    await store.addReceivedSats('m1', 7, { usd: '1.00', chf: null, eur: '0.90', php: null });
    expect(sql.executes[0]?.text).toMatch(/received_sats = received_sats \+/);
    expect(sql.executes[0]?.text).toContain('WHEN $2::bigint = 0 THEN received_fiat_usd');
    expect(sql.executes[0]?.text).not.toMatch(/sats = sats \+/);
    expect(sql.executes[0]?.text).not.toMatch(/goal_funded_at/);
    expect(sql.executes[0]?.params).toEqual(['m1', 7, '1.00', null, '0.90', null]);
    await store.addReceivedSats('m1', 3, null);
    expect(sql.executes[1]?.params).toEqual(['m1', 3, null, null, null, null]);
  });

  it('claimZapPayment lowercases the hash and accepts a new or stored receipt owner', async () => {
    const sql = new MockSql();
    sql.queryQueue = [[{ receipt_event_id: 'receipt-a' }], [], [{ receipt_event_id: 'receipt-a' }]];
    const at = new Date('2026-09-18T12:00:00.000Z');
    const paymentHash = 'AB'.repeat(32);
    const store = new PostgresMessageStore(sql);
    expect(await store.claimZapPayment(paymentHash, 'receipt-a', at)).toBe(true);
    expect(await store.claimZapPayment(paymentHash.toLowerCase(), 'receipt-a', at)).toBe(true);
    expect(sql.executes).toHaveLength(0);
    expect(sql.queries).toHaveLength(3);
    expect(sql.queries[0]?.text).toMatch(/INSERT INTO nostr_zap_payment/);
    expect(sql.queries[0]?.text).toMatch(/ON CONFLICT \(payment_hash\) DO NOTHING/);
    expect(sql.queries[0]?.text).toMatch(/RETURNING receipt_event_id/);
    expect(sql.queries[0]?.params).toEqual([paymentHash.toLowerCase(), 'receipt-a', at]);
    expect(sql.queries[2]?.text).toMatch(/SELECT receipt_event_id/);
    expect(sql.queries[2]?.text).toMatch(/WHERE payment_hash = \$1/);
    expect(sql.queries[2]?.params).toEqual([paymentHash.toLowerCase()]);
  });

  it('zapPaymentReceiptId selects the owner of the lowercased hash', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.zapPaymentReceiptId('CD'.repeat(32))).toBeUndefined();
    sql.nextRows = [{ receipt_event_id: 'receipt-a' }];
    expect(await store.zapPaymentReceiptId('CD'.repeat(32))).toBe('receipt-a');
    expect(sql.executes).toEqual([]);
    expect(sql.queries[0]?.text).toMatch(/SELECT receipt_event_id\s+FROM nostr_zap_payment/);
    expect(sql.queries[0]?.params).toEqual(['cd'.repeat(32)]);
  });

  it('claimZapPayment rejects a receipt id that does not own the hash', async () => {
    const sql = new MockSql();
    sql.queryQueue = [[], [{ receipt_event_id: 'receipt-a' }]];
    const store = new PostgresMessageStore(sql);
    expect(await store.claimZapPayment('ab'.repeat(32), 'receipt-b', new Date(0))).toBe(false);
  });

  it('claimZapPayment returns false when the ownership row is unavailable', async () => {
    const sql = new MockSql();
    sql.queryQueue = [[], []];
    const store = new PostgresMessageStore(sql);
    expect(await store.claimZapPayment('ab'.repeat(32), 'receipt-a', new Date(0))).toBe(false);
  });

  it('recordZapReceipt conflict returns false without sats update', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    expect(await store.recordZapReceipt('r1', 'm1', 21, null)).toBe(false);
    expect(sql.executes).toEqual([]);
  });

  it('updateText issues UPDATE … RETURNING and maps the row', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'bio',
        created_at: new Date(0),
        has_photo: false,
        event_id: 'ee'.repeat(32),
        nostr_publish_state: 'published',
        sats: 21,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const updated = await store.updateText('m1', 'bio');
    if (typeof updated !== 'object' || updated === null) {
      throw new Error('expected a message row');
    }
    expect(updated.text).toBe('bio');
    expect(updated.sats).toBe(21);
    expect(updated.eventId).toBe('ee'.repeat(32));
    expect(sql.queries[0]?.text).toMatch(
      /UPDATE message SET text = \$2 WHERE id = \$1 AND deleted_at IS NULL RETURNING/,
    );
    expect(sql.queries[0]?.text).toMatch(/\(photo IS NOT NULL\) AS has_photo/);
    expect(sql.queries[0]?.params).toEqual(['m1', 'bio']);
    sql.nextRows = [];
    expect(await store.updateText('missing', 'x')).toBeUndefined();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'next',
        created_at: new Date(0),
        has_photo: false,
        sats: 21,
      },
    ];
    const edited = await store.updateText('m1', 'next', {
      id: 'e1',
      messageId: 'm1',
      actorId: 'staff',
      createdAt: new Date(0),
      field: 'text',
      before: 'bio',
      after: 'next',
    });
    if (typeof edited !== 'object' || edited === null) {
      throw new Error('expected a message row');
    }
    expect(edited.text).toBe('next');
    const history = sql.queries[2];
    expect(history?.text).toMatch(/FOR UPDATE/);
    expect(history?.text).toMatch(/locked\.text IS DISTINCT FROM \$2/);
    expect(history?.text).toMatch(/INSERT INTO message_edit/);
    expect(history?.text).not.toMatch(/AS has_photo/);
    expect(history?.params?.[2]).toBe('e1');
    expect(sql.queries[3]?.text).toMatch(/FROM message WHERE id = \$1/);
    expect(sql.queries).toHaveLength(4);
    expect(sql.executes).toEqual([]);
    sql.nextRows = [];
    expect(
      await store.updateText('missing', 'gone', {
        id: 'e-miss',
        messageId: 'missing',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'text',
        before: 'bio',
        after: 'gone',
      }),
    ).toBeUndefined();
  });

  it('setPlace and setShopAccount write history in the same statement', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'm1' }];
    const store = new PostgresMessageStore(sql);
    const changed = await store.setPlace(
      'm1',
      { lat: 1, lng: 2, label: null, address: null },
      {
        id: 'e-place',
        messageId: 'm1',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'place',
        before: null,
        after: { lat: 1, lng: 2, label: null, address: null },
      },
    );
    expect(changed).toBe(true);
    expect(sql.queries[0]?.text).toMatch(/place_lat IS DISTINCT FROM \$2/);
    expect(sql.queries[0]?.text).toMatch(/place_street IS DISTINCT FROM \$5/);
    expect(sql.queries[0]?.text).toMatch(/place_country IS DISTINCT FROM \$9/);
    expect(sql.queries[0]?.text).toMatch(/INSERT INTO message_edit/);
    expect(sql.executes).toEqual([]);
    sql.nextRows = [];
    expect(
      await store.setShopAccount('missing', null, {
        id: 'e-shop',
        messageId: 'missing',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'shop_account',
        before: { id: 'shop-acc', username: 'luna', name: 'Luna' },
        after: null,
      }),
    ).toBe(false);
    expect(sql.queries.at(-1)?.text).toMatch(/shop_account_id IS DISTINCT FROM \$2/);
    expect(sql.queries.at(-1)?.text).toMatch(/INSERT INTO message_edit/);
  });

  it('create binds shop_account_id on a top-level note and null on a reply', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const account = { id: 'shop-acc', username: 'luna', name: 'Luna' };
    await store.create({
      id: 'm1',
      accountId: 'acc',
      name: 'Ada',
      text: 'Cafe #21GiftsShop',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      shopAccount: account,
    });
    expect(sql.executes[0]?.text).toMatch(/shop_account_id/);
    expect(sql.executes[0]?.params?.[38]).toBe('shop-acc');
    sql.nextRows = [{ id: 'child-shop' }];
    await store.create({
      id: 'child-shop',
      accountId: 'acc',
      name: 'Ada',
      text: 'reply',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'parent-1',
      shopAccount: account,
    });
    expect(sql.queries.at(-1)?.params?.[38]).toBeNull();
  });

  it('updatePhoto issues UPDATE … RETURNING and maps the row', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'bio',
        created_at: new Date(0),
        has_photo: true,
        event_id: 'ee'.repeat(32),
        nostr_publish_state: 'published',
        sats: 21,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const updated = await store.updatePhoto('m1', {
      ...JPEG,
      takenAt: '2020-01-01T00:00:00+00:00',
    });
    expect(updated?.hasPhoto).toBe(true);
    expect(updated?.sats).toBe(21);
    expect(updated?.eventId).toBe('ee'.repeat(32));
    expect(sql.queries[0]?.text).toMatch(
      /UPDATE message SET photo = \$2, photo_content_type = \$3, photo_taken_at = \$4 WHERE id = \$1 RETURNING/,
    );
    expect(sql.queries[0]?.params).toEqual([
      'm1',
      JPEG.bytes,
      'image/jpeg',
      '2020-01-01T00:00:00+00:00',
    ]);
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'bio',
        created_at: new Date(0),
        has_photo: false,
        event_id: 'ee'.repeat(32),
        nostr_publish_state: 'published',
        sats: 21,
      },
    ];
    const cleared = await store.updatePhoto('m1', null);
    expect(cleared?.hasPhoto).toBe(false);
    expect(sql.queries[1]?.params).toEqual(['m1', null, null, null]);
    sql.nextRows = [];
    expect(await store.updatePhoto('missing', JPEG)).toBeUndefined();
  });

  it('replacePhotos writes the new stills and drops leftover extras in one statement', async () => {
    const sql = new MockSql();
    const row = {
      id: 'm1',
      account_id: 'acc',
      name: 'Ada',
      text: 'Shop #21GiftsShop',
      created_at: new Date(0),
      has_photo: true,
      photo_count: 2,
      event_id: 'ee'.repeat(32),
      nostr_publish_state: 'published',
      sats: 21,
    };
    sql.queryQueue = [[{ id: 'm1' }], [row]];
    const store = new PostgresMessageStore(sql);
    const updated = await store.replacePhotos('m1', [
      { ...JPEG, takenAt: '2020-01-01T00:00:00+00:00' },
      JPEG2,
      { ...JPEG2, takenAt: '2020-01-02T00:00:00+00:00' },
    ]);
    expect(updated?.id).toBe('m1');
    expect(updated?.photoCount).toBe(2);
    expect(sql.executes).toEqual([]);
    expect(sql.queries).toHaveLength(2);
    const statement = sql.queries[0]?.text ?? '';
    expect(statement).toMatch(/UPDATE message\s+SET photo = \$2/);
    expect(statement).not.toMatch(/AS has_photo/);
    expect(statement).toMatch(/SELECT id FROM updated/);
    expect(sql.queries[1]?.text).toMatch(/FROM message WHERE id = \$1/);
    expect(statement).toMatch(/ON CONFLICT \(message_id, idx\) DO UPDATE/);
    expect(statement).toMatch(/extra\.idx > \$32/);
    expect(statement.indexOf('UPDATE message')).toBeLessThan(
      statement.indexOf('INSERT INTO message_extra_photo'),
    );
    expect(statement.indexOf('INSERT INTO message_extra_photo')).toBeLessThan(
      statement.indexOf('DELETE FROM message_extra_photo'),
    );
    expect(sql.queries[0]?.params?.[3]).toBe('2020-01-01T00:00:00+00:00');
    expect(sql.queries[0]?.params?.[6]).toBeNull();
    expect(sql.queries[0]?.params?.[9]).toBe('2020-01-02T00:00:00+00:00');
    expect(sql.queries[0]?.params?.at(-1)).toBe(2);
    sql.queryQueue = [[{ id: 'm1' }], [row]];
    const one = await store.replacePhotos('m1', [JPEG]);
    expect(one?.id).toBe('m1');
    const oneWrite = sql.queries[2];
    expect(oneWrite?.params?.[3]).toBeNull();
    expect(oneWrite?.params?.at(-1)).toBe(0);
    const missed = new MockSql();
    missed.queryQueue = [[]];
    expect(await new PostgresMessageStore(missed).replacePhotos('m1', [])).toBeUndefined();
    expect(missed.executes).toEqual([]);
    expect(missed.queries[0]?.params?.at(-1)).toBe(-1);
    expect(missed.queries[0]?.text).toMatch(/DELETE FROM message_extra_photo/);
    sql.queryQueue = [[]];
    expect(await store.replacePhotos('missing', [JPEG])).toBeUndefined();
    const failing = new MockSql();
    failing.queryError = new Error('extra');
    await expect(
      new PostgresMessageStore(failing).replacePhotos('m1', [JPEG, JPEG2]),
    ).rejects.toThrow('extra');
    expect(failing.executes).toEqual([]);
    expect(failing.queries).toHaveLength(1);
    expect(failing.queries[0]?.text).toMatch(/ON CONFLICT/);
    expect(failing.queries[0]?.text).toMatch(/DELETE FROM message_extra_photo/);
  });

  it('getById maps nostr_event JSON string', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        event_id: 'abc123',
        nostr_publish_state: 'pending',
        sats: 0,
        nostr_event: JSON.stringify({ id: 'abc123', kind: 1 }),
      },
    ];
    const mapped = await new PostgresMessageStore(sql).getById('m1');
    expect(mapped?.nostrEvent?.['id']).toBe('abc123');
  });

  it('listPendingSigned and clearSignedEvent hit Postgres', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: true,
        event_id: 'ab'.repeat(32),
        nostr_publish_state: 'pending',
        sats: 0,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const pending = await store.listPendingSigned(7);
    expect(pending[0]?.id).toBe('m1');
    expect(pending[0]?.hasPhoto).toBe(true);
    const listSql = sql.queries.at(-1)?.text ?? '';
    expect(listSql).toMatch(/event_id IS NOT NULL/);
    expect(listSql).toMatch(/tag->>1 = 'bitcoin'/);
    expect(listSql).toMatch(/ORDER BY created_at ASC,\s*id ASC/);
    expect(listSql).toMatch(/\(photo IS NOT NULL\) AS has_photo/);
    expect(listSql).toMatch(/has_photo/);
    expect(listSql).not.toMatch(/SELECT[^;]*\bphoto\b(?!\s+IS\s+NOT\s+NULL)/i);
    await store.clearSignedEvent('m1', 'ab'.repeat(32));
    expect(sql.executes.at(-1)?.text).toMatch(/event_id = NULL/);
    expect(sql.executes.at(-1)?.text).toMatch(/event_id IS NOT DISTINCT FROM/);
    expect(sql.executes.at(-1)?.text).toMatch(/nostr_publish_state = 'pending'/);
    expect(sql.executes.at(-1)?.text).toMatch(/NOT EXISTS/);
  });

  it('listSignedMissingPhoto and resetSignedEvent hit Postgres', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: '',
        created_at: new Date(0),
        has_photo: true,
        event_id: 'ab'.repeat(32),
        nostr_publish_state: 'published',
        sats: 0,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const missing = await store.listSignedMissingPhoto(4);
    expect(missing[0]?.id).toBe('m1');
    const listSql = sql.queries.at(-1)?.text ?? '';
    expect(listSql).toMatch(/parent_id IS NULL/);
    expect(listSql).toMatch(/NOT EXISTS/);
    expect(listSql).toMatch(/photo IS NOT NULL/);
    expect(listSql).toMatch(/sats = 0/);
    expect(listSql).toMatch(/nostr_publish_state = 'published'/);
    expect(listSql).toMatch(/nostr_attempts < 5/);
    expect(listSql).toMatch(/\/messages\/' \|\| id::text \|\| '\/photo\./);
    await store.resetSignedEvent('m1', 'ab'.repeat(32));
    expect(sql.executes.at(-1)?.text).toMatch(/nostr_publish_state = 'pending'/);
    expect(sql.executes.at(-1)?.text).toMatch(/nostr_attempts = message\.nostr_attempts \+ 1/);
    expect(sql.executes.at(-1)?.text).toMatch(
      /nostr_first_attempt_at = COALESCE\(message\.nostr_first_attempt_at, now\(\)\)/,
    );
    expect(sql.executes.at(-1)?.text).toMatch(/event_id IS NOT DISTINCT FROM/);
    expect(sql.executes.at(-1)?.text).toMatch(/sats = 0/);
    expect(sql.executes.at(-1)?.text).toMatch(/NOT EXISTS/);
    expect(sql.executes.at(-1)?.params).toEqual(['m1', 'ab'.repeat(32)]);
  });

  it('listSignedMissingVideo hits Postgres', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'clip',
        created_at: new Date(0),
        has_photo: false,
        video_content_type: 'video/mp4',
        event_id: 'ab'.repeat(32),
        nostr_publish_state: 'published',
        sats: 0,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const missing = await store.listSignedMissingVideo(4);
    expect(missing[0]?.id).toBe('m1');
    const listSql = sql.queries.at(-1)?.text ?? '';
    expect(listSql).toMatch(/parent_id IS NULL/);
    expect(listSql).toMatch(/NOT EXISTS/);
    expect(listSql).toMatch(
      /video_content_type IN \('video\/mp4', 'video\/webm', 'video\/quicktime'\)/,
    );
    expect(listSql).toMatch(/sats = 0/);
    expect(listSql).toMatch(/nostr_publish_state = 'published'/);
    expect(listSql).toMatch(/nostr_attempts < 5/);
    expect(listSql).toMatch(/\/messages\/' \|\| id::text \|\| '\/video\./);
  });

  it('listSignedMissingHashtags hits Postgres', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'ohne foto funktioniert es',
        created_at: new Date(0),
        has_photo: false,
        event_id: 'ab'.repeat(32),
        nostr_publish_state: 'published',
        sats: 0,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const missing = await store.listSignedMissingHashtags(4);
    expect(missing[0]?.id).toBe('m1');
    const listSql = sql.queries.at(-1)?.text ?? '';
    expect(listSql).toMatch(/sats = 0/);
    expect(listSql).toMatch(/NOT EXISTS/);
    expect(listSql).toMatch(/nostr_publish_state = 'published'/);
    expect(listSql).toMatch(/nostr_attempts < 5/);
    expect(listSql).toMatch(/jsonb_typeof\(nostr_event->'content'\) IS DISTINCT FROM 'string'/);
    expect(listSql).toContain('#21gifts([^a-z0-9_]|$)');
    expect(listSql).toContain('#bitcoin([^a-z0-9_]|$)');
    expect(listSql).toMatch(/ORDER BY created_at ASC,\s*id ASC/);
  });

  it('listSignedMissingHashtags extras map extends the Postgres hashtag scan', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'm1',
        account_id: 'acc',
        name: 'Ada',
        text: 'x',
        created_at: new Date(0),
        has_photo: false,
        event_id: 'ab'.repeat(32),
        nostr_publish_state: 'published',
        sats: 0,
      },
    ];
    const store = new PostgresMessageStore(sql);
    await store.listSignedMissingHashtags(4, new Map());
    const emptySql = sql.queries.at(-1)?.text ?? '';
    expect(emptySql).toContain('#21gifts([^a-z0-9_]|$)');
    expect(emptySql).toContain('#bitcoin([^a-z0-9_]|$)');
    expect(emptySql).not.toMatch(/unnest/i);
    expect(sql.queries.at(-1)?.params).toEqual([4]);
    const missing = await store.listSignedMissingHashtags(4, new Map([['acc', ['Berlin']]]));
    expect(missing[0]?.id).toBe('m1');
    const extraSql = sql.queries.at(-1)?.text ?? '';
    expect(extraSql).toContain('#21gifts([^a-z0-9_]|$)');
    expect(extraSql).toContain('#bitcoin([^a-z0-9_]|$)');
    expect(extraSql).toMatch(/unnest/i);
    expect(extraSql).toMatch(/extra\.pattern/);
    expect(sql.queries.at(-1)?.params).toEqual([4, '{"acc"}', `{"#berlin([^a-z0-9_]|$)"}`]);
    await store.listSignedMissingHashtags(4, new Map([['acc', ['St.Gallen']]]));
    expect(sql.queries.at(-1)?.params).toEqual([4, '{"acc"}', `{"#st\\\\.gallen([^a-z0-9_]|$)"}`]);
  });

  it('listSignedMissingHashtags excludeIds binds before LIMIT', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    const profileId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    await store.listSignedMissingHashtags(4);
    expect(sql.queries.at(-1)?.text ?? '').not.toMatch(/ANY/);
    expect(sql.queries.at(-1)?.params).toEqual([4]);

    await store.listSignedMissingHashtags(4, new Map(), new Set());
    expect(sql.queries.at(-1)?.text ?? '').not.toMatch(/ANY/);
    expect(sql.queries.at(-1)?.params).toEqual([4]);

    await store.listSignedMissingHashtags(4, new Map([['acc', ['Berlin']]]));
    expect(sql.queries.at(-1)?.text ?? '').not.toMatch(/ANY/);
    expect(sql.queries.at(-1)?.params).toEqual([4, '{"acc"}', `{"#berlin([^a-z0-9_]|$)"}`]);

    await store.listSignedMissingHashtags(4, undefined, new Set([profileId]));
    const excludeOnlySql = sql.queries.at(-1)?.text ?? '';
    expect(excludeOnlySql).toMatch(/ANY/);
    expect(excludeOnlySql).toMatch(/\$2::text\[\]/);
    expect(sql.queries.at(-1)?.params).toEqual([4, `{"${profileId}"}`]);

    await store.listSignedMissingHashtags(4, new Map([['acc', ['Berlin']]]), new Set([profileId]));
    const extraExcludeSql = sql.queries.at(-1)?.text ?? '';
    expect(extraExcludeSql).toMatch(/ANY/);
    expect(extraExcludeSql).toMatch(/unnest/i);
    expect(extraExcludeSql).toMatch(/\$4::text\[\]/);
    expect(sql.queries.at(-1)?.params).toEqual([
      4,
      '{"acc"}',
      `{"#berlin([^a-z0-9_]|$)"}`,
      `{"${profileId}"}`,
    ]);

    await store.listSignedMissingHashtags(4, undefined, new Set(['id"quote', 'id\\slash']));
    expect(sql.queries.at(-1)?.text ?? '').toMatch(/\$2::text\[\]/);
    expect(sql.queries.at(-1)?.params).toEqual([4, '{"id\\"quote","id\\\\slash"}']);
  });

  it('propagates getPhoto query errors', async () => {
    const sql = new MockSql();
    sql.queryError = new Error('photo boom');
    await expect(new PostgresMessageStore(sql).getPhoto('m1')).rejects.toThrow('photo boom');
  });

  it('listReplies and listPublishedEventIds hit Postgres filters', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'r1',
        account_id: 'acc',
        name: 'Ada',
        text: 'hi',
        created_at: new Date(0),
        has_photo: false,
        parent_id: 'm1',
        author_pubkey: 'aa'.repeat(32),
      },
    ];
    const store = new PostgresMessageStore(sql);
    const replies = await store.listReplies('m1', 50);
    expect(replies[0]?.parentId).toBe('m1');
    expect(replies[0]?.accountId).toBe('acc');
    expect(sql.queries[0]?.text).toMatch(/WHERE parent_id = \$1/);
    expect(sql.queries[0]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(
      /account_id IS NOT NULL\s+OR \(author_pubkey IS NOT NULL\s+AND EXISTS \(\s+SELECT 1 FROM nostr_zapper z\s+WHERE z\.pubkey = lower\(message\.author_pubkey\)/,
    );
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at ASC, id ASC/);
    expect(sql.queries[0]?.params).toEqual(['m1', 50]);
    sql.nextRows = [{ event_id: 'ee'.repeat(32) }];
    expect(await store.listPublishedEventIds(7)).toEqual(['ee'.repeat(32)]);
    expect(sql.queries[1]?.text).toMatch(/event_id IS NOT NULL AND parent_id IS NULL/);
    expect(sql.queries[1]?.params).toEqual([7]);
  });

  it('listChildIds selects ids by parent_id with any deleted_at', async () => {
    const sql = new MockSql();
    sql.nextRows = [{ id: 'c1' }, { id: 'c2' }];
    const ids = await new PostgresMessageStore(sql).listChildIds('p1');
    expect(ids).toEqual(['c1', 'c2']);
    expect(sql.queries[0]?.text).toBe('SELECT id FROM message WHERE parent_id = $1');
    expect(sql.queries[0]?.params).toEqual(['p1']);
    expect(sql.queries[0]?.text).not.toMatch(/deleted_at/);
  });

  it('listReplies includeHidden omits deleted_at IS NULL and keeps member oldest-first order', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    await store.listReplies('p1', 10, true);
    expect(sql.queries[0]?.text).toMatch(/WHERE parent_id = \$1\s+AND \(account_id IS NOT NULL/);
    expect(sql.queries[0]?.text).not.toMatch(/deleted_at IS NULL/);
    expect(sql.queries[0]?.text).toMatch(/account_id IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/nostr_zapper/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at ASC, id ASC/);
    expect(sql.queries[0]?.params).toEqual(['p1', 10]);
    await store.listReplies('p1', 10);
    expect(sql.queries[1]?.text).toMatch(/deleted_at IS NULL/);
    expect(sql.queries[1]?.text).toMatch(/account_id IS NOT NULL/);
    expect(sql.queries[1]?.text).toMatch(/ORDER BY created_at ASC, id ASC/);
  });

  it('recordInvoiceAttempt inserts into message_invoice with jsonb zap_request and lnurl_response', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageInvoiceAttempt = {
      id: 'inv-1',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: 'a@b.com',
      zapRequest: { kind: 9734 },
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: 'bb'.repeat(32),
      isNip57Invoice: true,
      lnurlResponse: { pr: 'lnbc1', status: 'OK' },
    };
    await store.recordInvoiceAttempt(row);
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO message_invoice/);
    expect(sql.executes[0]?.text).toMatch(/zap_request/);
    expect(sql.executes[0]?.text).toMatch(/lnurl_response/);
    expect(typeof sql.executes[0]?.params[7]).not.toBe('string');
    expect(sql.executes[0]?.params[7]).toStrictEqual(row.zapRequest);
    expect(sql.executes[0]?.params[14]).toBe(true);
    expect(typeof sql.executes[0]?.params[15]).not.toBe('string');
    expect(sql.executes[0]?.params[15]).toStrictEqual(row.lnurlResponse);
    expect(sql.executes[0]?.text).toMatch(/heart/);
    expect(sql.executes[0]?.params[23]).toBe(false);
    // A new row always writes the check mark; only rows before the column are NULL.
    expect(sql.executes[0]?.text).toMatch(/fiat_spot_checked/);
    expect(sql.executes[0]?.params[24]).toBe(false);
  });

  it('recordInvoiceAttempt binds fiat_spot_checked true for a spot-checked pin', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    await store.recordInvoiceAttempt({
      id: 'inv-checked',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: true,
      fiatSpotChecked: true,
      amountChf: '0.01',
    });
    expect(sql.executes[0]?.params[18]).toBe(true);
    expect(sql.executes[0]?.params[24]).toBe(true);
  });

  it('recordInvoiceAttempt binds heart true', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    await store.recordInvoiceAttempt({
      id: 'inv-heart',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      heart: true,
    });
    expect(sql.executes[0]?.params[23]).toBe(true);
  });

  it('recordInvoiceAttempt binds null zap_request when the attempt has none', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageInvoiceAttempt = {
      id: 'inv-null',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'not_found',
      httpStatus: 404,
      pr: null,
      paymentHash: null,
      description: null,
      descriptionHash: null,
      isNip57Invoice: false,
      lnurlResponse: null,
    };
    await store.recordInvoiceAttempt(row);
    expect(sql.executes[0]?.params[7]).toBeNull();
    expect(sql.executes[0]?.params[15]).toBeNull();
    expect(sql.executes[0]?.params[18]).toBe(false);
    expect(sql.executes[0]?.params[19]).toBeNull();
  });

  it('recordInvoiceAttempt binds a pinned fiat snapshot', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageInvoiceAttempt = {
      id: 'inv-pin',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 21,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc1',
      paymentHash: 'aa'.repeat(32),
      description: null,
      descriptionHash: null,
      isNip57Invoice: true,
      lnurlResponse: null,
      fiatPinned: true,
      amountUsd: '5.00',
      amountChf: '4.00',
      amountEur: '4.50',
      amountPhp: '280.00',
      fiatSpotChecked: true,
    };
    await store.recordInvoiceAttempt(row);
    expect(sql.executes[0]?.params.slice(18)).toEqual([
      true,
      '5.00',
      '4.00',
      '4.50',
      '280.00',
      false,
      true,
    ]);
  });

  it('listInvoiceAttempts maps Date/string created_at, numeric amount, and JSON zap_request', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'inv-1',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        message_id: 'm1',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: '21',
        lightning_address: 'a@b.com',
        zap_request: { kind: 9734 },
        result: 'ok',
        http_status: 200,
        pr: 'lnbc1',
        payment_hash: 'aa'.repeat(32),
        description: null,
        description_hash: 'bb'.repeat(32),
        is_nip57_invoice: true,
        lnurl_response: { pr: 'lnbc1' },
      },
      {
        id: 'inv-2',
        created_at: '2026-08-27T12:00:00.000Z',
        message_id: 'm2',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: 7,
        lightning_address: null,
        zap_request: JSON.stringify({ kind: 9734, content: 'x' }),
        result: 'noZap',
        http_status: 400,
        pr: null,
        payment_hash: null,
        description: 'plain',
        description_hash: null,
        is_nip57_invoice: 0,
        lnurl_response: JSON.stringify({ error: 'noZap' }),
      },
      {
        id: 'inv-3',
        created_at: new Date('2026-08-26T12:00:00.000Z'),
        message_id: 'm3',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: 0,
        lightning_address: null,
        zap_request: 'not-json',
        result: 'bad_body',
        http_status: 400,
        pr: null,
        payment_hash: null,
        description: null,
        description_hash: null,
        is_nip57_invoice: null,
        lnurl_response: 'not-json',
      },
      {
        id: 'inv-4',
        created_at: new Date('2026-08-25T12:00:00.000Z'),
        message_id: 'm4',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: 0,
        lightning_address: null,
        zap_request: null,
        result: 'not_found',
        http_status: 404,
        pr: null,
        payment_hash: null,
        description: null,
        description_hash: null,
        is_nip57_invoice: false,
        lnurl_response: null,
      },
      {
        id: 'inv-5',
        created_at: new Date('2026-08-24T12:00:00.000Z'),
        message_id: 'm5',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: 0,
        lightning_address: null,
        zap_request: '[1,2]',
        result: 'bad_body',
        http_status: 400,
        pr: null,
        payment_hash: null,
        description: null,
        description_hash: null,
        is_nip57_invoice: false,
        lnurl_response: '[1,2]',
      },
      {
        id: 'inv-pin',
        created_at: new Date('2026-08-23T12:00:00.000Z'),
        message_id: 'm6',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: 21,
        lightning_address: null,
        zap_request: null,
        result: 'ok',
        http_status: 200,
        pr: 'lnbc-pin',
        payment_hash: 'cc'.repeat(32),
        description: null,
        description_hash: null,
        is_nip57_invoice: true,
        lnurl_response: null,
        fiat_pinned: true,
        fiat_usd: '5.00',
        fiat_chf: '4.00',
        fiat_eur: '4.50',
        fiat_php: '280.00',
        fiat_spot_checked: true,
      },
      {
        id: 'inv-pin-null',
        created_at: new Date('2026-08-22T12:00:00.000Z'),
        message_id: 'm7',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: 21,
        lightning_address: null,
        zap_request: null,
        result: 'ok',
        http_status: 200,
        pr: 'lnbc-null',
        payment_hash: 'dd'.repeat(32),
        description: null,
        description_hash: null,
        is_nip57_invoice: true,
        lnurl_response: null,
        fiat_pinned: false,
        fiat_usd: null,
        fiat_chf: null,
        fiat_eur: null,
        fiat_php: null,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listInvoiceAttempts(50);
    expect(sql.queries[0]?.text).toMatch(/FROM message_invoice/);
    expect(sql.queries[0]?.text).toMatch(/lnurl_response/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT \$1/);
    expect(sql.queries[0]?.params).toEqual([50]);
    expect(listed[0]?.amountSats).toBe(21);
    expect(listed[0]?.zapRequest).toEqual({ kind: 9734 });
    expect(listed[0]?.isNip57Invoice).toBe(true);
    expect(listed[0]?.lnurlResponse).toEqual({ pr: 'lnbc1' });
    expect(listed[1]?.createdAt.toISOString()).toBe('2026-08-27T12:00:00.000Z');
    expect(listed[1]?.zapRequest).toEqual({ kind: 9734, content: 'x' });
    expect(listed[1]?.isNip57Invoice).toBe(false);
    expect(listed[1]?.lnurlResponse).toEqual({ error: 'noZap' });
    expect(listed[2]?.zapRequest).toBeNull();
    expect(listed[2]?.lnurlResponse).toBeNull();
    expect(listed[3]?.zapRequest).toBeNull();
    expect(listed[3]?.lnurlResponse).toBeNull();
    expect(listed[4]?.zapRequest).toBeNull();
    expect(listed[4]?.lnurlResponse).toBeNull();
    expect(listed[0]?.fiatPinned).toBe(false);
    expect(listed[0]?.amountUsd).toBeNull();
    expect(listed[5]?.fiatPinned).toBe(true);
    expect(listed[5]?.amountUsd).toBe('5.00');
    expect(listed[5]?.amountChf).toBe('4.00');
    expect(listed[5]?.amountEur).toBe('4.50');
    expect(listed[5]?.amountPhp).toBe('280.00');
    expect(listed[5]?.fiatSpotChecked).toBe(true);
    // A row without the column (NULL, before it existed) reads as unchecked.
    expect(listed[0]?.fiatSpotChecked).toBeUndefined();
    expect(sql.queries[0]?.text).toMatch(/fiat_spot_checked/);
    expect(listed[6]?.fiatPinned).toBe(false);
    expect(listed[6]?.amountUsd).toBeNull();
    expect(listed[6]?.amountPhp).toBeNull();
  });

  it('listRecentOkInvoiceAttempts filters ok since window and maps rows', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'inv-1',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        message_id: 'm1',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: '21',
        lightning_address: 'a@b.com',
        zap_request: { kind: 9734 },
        result: 'ok',
        http_status: 200,
        pr: 'lnbc1',
        payment_hash: 'aa'.repeat(32),
        description: null,
        description_hash: 'bb'.repeat(32),
        is_nip57_invoice: true,
        lnurl_response: { pr: 'lnbc1' },
      },
    ];
    const store = new PostgresMessageStore(sql);
    const since = new Date('2026-08-28T00:00:00.000Z');
    const listed = await store.listRecentOkInvoiceAttempts(since, 50);
    expect(sql.queries[0]?.text).toMatch(/FROM message_invoice/);
    expect(sql.queries[0]?.text).toMatch(/result = 'ok'/);
    expect(sql.queries[0]?.text).toMatch(/created_at >= \$1/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(sql.queries[0]?.text).toMatch(/LIMIT \$2/);
    expect(sql.queries[0]?.params).toEqual([since, 50]);
    expect(listed[0]?.amountSats).toBe(21);
    expect(listed[0]?.zapRequest).toEqual({ kind: 9734 });
    expect(listed[0]?.isNip57Invoice).toBe(true);
    expect(listed[0]?.lnurlResponse).toEqual({ pr: 'lnbc1' });
  });

  it('recordZapIngest inserts into nostr_zap_ingest', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: ZapIngestRow = {
      id: 'zi-1',
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      receiptId: 'r1',
      noteEventId: 'ee'.repeat(32),
      messageId: 'm1',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'aa'.repeat(32),
      receipt: { id: 'r1', kind: 9735 },
    };
    await store.recordZapIngest(row);
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toMatch(/INSERT INTO nostr_zap_ingest/);
    expect(typeof sql.executes[0]?.params[9]).not.toBe('string');
    expect(sql.executes[0]?.params[9]).toStrictEqual(row.receipt);
  });

  it('listZapIngests maps receipt JSON string, non-indexed outcome, and null amount', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'zi-1',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        receipt_id: 'r1',
        note_event_id: 'ee'.repeat(32),
        message_id: 'm1',
        outcome: 'indexed',
        reason: null,
        amount_sats: '21',
        receipt_pubkey: 'aa'.repeat(32),
        receipt: JSON.stringify({ id: 'r1', kind: 9735 }),
        fiat_usd: '1.00',
        fiat_chf: '0.80',
        fiat_eur: '0.90',
        fiat_php: '50.00',
      },
      {
        id: 'zi-2',
        created_at: '2026-08-27T12:00:00.000Z',
        receipt_id: 'r2',
        note_event_id: null,
        message_id: null,
        outcome: 'weird',
        reason: 'sig',
        amount_sats: null,
        receipt_pubkey: null,
        receipt: 'not-json',
        fiat_usd: null,
        fiat_chf: null,
        fiat_eur: null,
        fiat_php: null,
      },
      {
        id: 'zi-3',
        created_at: new Date('2026-08-26T12:00:00.000Z'),
        receipt_id: 'r3',
        note_event_id: null,
        message_id: null,
        outcome: 'rejected',
        reason: 'error',
        amount_sats: null,
        receipt_pubkey: null,
        receipt: null,
      },
      {
        id: 'zi-4',
        created_at: new Date('2026-08-25T12:00:00.000Z'),
        receipt_id: 'r4',
        note_event_id: null,
        message_id: null,
        outcome: 'rejected',
        reason: 'error',
        amount_sats: null,
        receipt_pubkey: null,
        receipt: '[1]',
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listZapIngests(10);
    expect(sql.queries[0]?.text).toMatch(/FROM nostr_zap_ingest/);
    expect(sql.queries[0]?.text).toMatch(/ORDER BY created_at DESC, id DESC/);
    expect(listed[0]?.outcome).toBe('indexed');
    expect(listed[0]?.amountSats).toBe(21);
    expect(listed[0]?.amountUsd).toBe('1.00');
    expect(listed[0]?.amountPhp).toBe('50.00');
    expect(listed[1]?.amountUsd).toBeNull();
    expect(listed[1]?.amountChf).toBeNull();
    expect(listed[0]?.receipt).toEqual({ id: 'r1', kind: 9735 });
    expect(listed[1]?.outcome).toBe('rejected');
    expect(listed[1]?.amountSats).toBeNull();
    expect(listed[1]?.receipt).toEqual({});
    expect(listed[2]?.receipt).toEqual({});
    expect(listed[3]?.receipt).toEqual({});
  });

  it('findOkInvoiceByPaymentHash queries ok rows newest first', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'inv-1',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        message_id: 'm1',
        payer_account_id: 'payer',
        author_account_id: 'auth',
        amount_sats: 21,
        lightning_address: null,
        zap_request: null,
        result: 'ok',
        http_status: 200,
        pr: 'lnbc',
        payment_hash: '11'.repeat(32),
        description: null,
        description_hash: null,
        is_nip57_invoice: true,
        lnurl_response: null,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const found = await store.findOkInvoiceByPaymentHash('11'.repeat(32));
    expect(sql.queries[0]?.text).toMatch(/payment_hash = \$1 AND result = 'ok'/);
    expect(sql.queries[0]?.text).toMatch(/heart/);
    expect(found?.id).toBe('inv-1');
    expect(found?.heart).toBe(false);
    const heartSql = new MockSql();
    heartSql.nextRows = [
      {
        id: 'inv-1',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        message_id: 'm1',
        payer_account_id: 'payer',
        author_account_id: 'auth',
        amount_sats: 21,
        lightning_address: null,
        zap_request: null,
        result: 'ok',
        http_status: 200,
        pr: 'lnbc',
        payment_hash: '11'.repeat(32),
        description: null,
        description_hash: null,
        is_nip57_invoice: true,
        lnurl_response: null,
        heart: true,
      },
    ];
    const heartStore = new PostgresMessageStore(heartSql);
    const foundHeart = await heartStore.findOkInvoiceByPaymentHash('11'.repeat(32));
    expect(foundHeart?.heart).toBe(true);
    expect(
      await new PostgresMessageStore(new MockSql()).findOkInvoiceByPaymentHash('x'),
    ).toBeUndefined();
  });

  it('sums all unassigned sats through close when the message is missing', async () => {
    const store = new InMemoryMessageStore();
    await store.recordZapReceipt('anon-missing', 'missing', 5, null);
    expect(await store.sumUnassignedCreditSats('missing', false, 'closed')).toBe(5);
  });

  it('sums all unassigned sats through close while the message is open', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'open', goalClosedAt: null });
    await store.recordZapReceipt('anon-open', 'open', 21, null);
    expect(await store.sumUnassignedCreditSats('open', false, 'closed')).toBe(21);
  });

  it('sums sats that have no payer account', async () => {
    const store = new InMemoryMessageStore();
    await store.recordZapReceipt('anon', 'm1', 5, null);
    await store.recordZapReceipt('named', 'm1', 21, null);
    await store.updateZapReceiptGift('named', { payerAccountId: 'giver' });
    expect(await store.sumUnassignedCreditSats('m1')).toBe(5);
    expect(await store.sumUnassignedCreditSats('other')).toBe(0);
    const sql = new MockSql();
    sql.queryQueue = [[], [{ sats: null }], [{ sats: '4' }], [{ sats: '7' }]];
    const postgres = new PostgresMessageStore(sql);
    expect(await postgres.sumUnassignedCreditSats('m1')).toBe(0);
    expect(await postgres.sumUnassignedCreditSats('m1')).toBe(0);
    expect(await postgres.sumUnassignedCreditSats('m1')).toBe(4);
    expect(await postgres.sumUnassignedCreditSats('m1', true, 'closed')).toBe(7);
    expect(sql.queries[0]?.text).toMatch(/payer_account_id IS NULL/);
    expect(sql.queries[3]?.text).toContain('r.message_id = $1::uuid');
    expect(sql.queries[3]?.text).toContain('$2::boolean');
    expect(sql.queries[3]?.text).toContain('$3::boolean');
    expect(sql.queries[3]?.text).not.toContain('$4::timestamptz');
    expect(sql.queries[3]?.params).toEqual(['m1', true, true]);
    expect(sql.queries[3]?.text).toContain('r.recorded_at <= m.goal_closed_at');
  });

  it('stores partial repayment parts and rejects a part above the remainder', async () => {
    const memory = new InMemoryMessageStore();
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    expect(
      await memory.markRepaymentPartPaid({
        messageId: 'm1',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 0,
        units: 4n,
        sats: 4,
        shareUnits: 10n,
        paidAt,
      }),
    ).toMatchObject({ partIndex: 0, units: 4n, sats: 4 });
    expect(await memory.listRepayments('m1')).toEqual([]);
    expect(await memory.listRepaymentParts('m1')).toHaveLength(1);
    expect(
      await memory.markRepaymentPartPaid({
        messageId: 'm1',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 1,
        units: 6n,
        sats: 6,
        shareUnits: 10n,
        paidAt,
      }),
    ).toMatchObject({ partIndex: 1, units: 6n });
    expect(await memory.listRepayments('m1')).toEqual([]);
    expect(
      await memory.markRepaymentPartPaid({
        messageId: 'm1',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 2,
        units: 1n,
        sats: 1,
        shareUnits: 10n,
        paidAt,
      }),
    ).toBeUndefined();
    expect(await memory.listRepaymentParts('m1')).toHaveLength(2);
  });

  it('keeps a repayment part immutable and releases a failed settlement claim', async () => {
    const memory = new InMemoryMessageStore();
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    await memory.markRepaymentPartPaid({
      messageId: 'immutable',
      dayIndex: 0,
      recipientAccountId: 'giver',
      partIndex: 0,
      units: 4n,
      sats: 40,
      shareUnits: 10n,
      paidAt,
    });
    expect(
      await memory.markRepaymentPartPaid({
        messageId: 'immutable',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 0,
        units: 5n,
        sats: 40,
        shareUnits: 10n,
        paidAt,
      }),
    ).toBeUndefined();

    expect(
      await memory.settleRepaymentPayment('AA', 'conflicting-receipt', paidAt, {
        kind: 'part',
        messageId: 'immutable',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 0,
        units: 4n,
        sats: 50,
        shareUnits: 10n,
        paidAt,
      }),
    ).toBe(false);
    expect(await memory.zapPaymentReceiptId('aa')).toBeUndefined();
    expect(await memory.listRepaymentParts('immutable')).toEqual([
      expect.objectContaining({ partIndex: 0, units: 4n, sats: 40 }),
    ]);

    expect(
      await memory.settleRepaymentPayment(
        'AB',
        'underpriced-receipt',
        paidAt,
        {
          kind: 'part',
          messageId: 'underpriced',
          dayIndex: 0,
          recipientAccountId: 'giver',
          partIndex: 0,
          units: 10n,
          sats: 5,
          shareUnits: 10n,
          paidAt,
        },
        true,
      ),
    ).toBe(false);
    expect(await memory.zapPaymentReceiptId('ab')).toBeUndefined();
    expect(await memory.listRepaymentParts('underpriced')).toEqual([]);
  });

  it('repairs a repayment row for an existing claim and releases a conflicting new claim', async () => {
    const memory = new InMemoryMessageStore();
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    const legacy = {
      kind: 'legacy' as const,
      messageId: 'legacy-share',
      dayIndex: 0,
      recipientAccountId: 'survivor',
      dueSats: 100,
      paidAt,
    };
    expect(await memory.settleRepaymentPayment('AA', 'exact-receipt', paidAt, legacy)).toBe(true);
    expect(await memory.settleRepaymentPayment('AA', 'exact-receipt', paidAt, legacy)).toBe(true);
    expect(await memory.listRepayments('legacy-share')).toEqual([
      {
        dayIndex: 0,
        recipientAccountId: 'survivor',
        dueSats: 100,
        paidAt,
      },
    ]);

    expect(await memory.claimZapPayment('AH', 'existing-legacy-receipt', paidAt)).toBe(true);
    expect(
      await memory.settleRepaymentPayment('AH', 'existing-legacy-receipt', paidAt, {
        ...legacy,
        dueSats: 101,
      }),
    ).toBe(true);
    expect(await memory.listRepayments('legacy-share')).toEqual([
      {
        dayIndex: 0,
        recipientAccountId: 'survivor',
        dueSats: 100,
        paidAt,
      },
    ]);

    expect(await memory.claimZapPayment('AC', 'claim-only-receipt', paidAt)).toBe(true);
    expect(
      await memory.settleRepaymentPayment('AC', 'claim-only-receipt', paidAt, {
        ...legacy,
        messageId: 'claim-only-share',
      }),
    ).toBe(true);
    expect(await memory.listRepayments('claim-only-share')).toEqual([
      {
        dayIndex: 0,
        recipientAccountId: 'survivor',
        dueSats: 100,
        paidAt,
      },
    ]);
    expect(
      await memory.isClaimOnlyRepaymentInvoice('AC', {
        kind: 'legacy',
        messageId: 'claim-only-share',
        dayIndex: 0,
        recipientAccountId: 'survivor',
      }),
    ).toBe(false);

    await memory.markRepaymentPartPaid({
      messageId: 'merged-legacy-share',
      dayIndex: 0,
      recipientAccountId: 'survivor',
      partIndex: 0,
      units: 100n,
      sats: 100,
      shareUnits: 100n,
      paidAt,
    });
    expect(await memory.claimZapPayment('AD', 'merged-legacy-receipt', paidAt)).toBe(true);
    expect(
      await memory.settleRepaymentPayment('AD', 'merged-legacy-receipt', paidAt, {
        ...legacy,
        messageId: 'merged-legacy-share',
      }),
    ).toBe(false);

    await memory.markRepaymentPartPaid({
      messageId: 'merged-part-share',
      dayIndex: 0,
      recipientAccountId: 'survivor',
      partIndex: 0,
      units: 100n,
      sats: 100,
      shareUnits: 200n,
      paidAt,
    });
    expect(await memory.claimZapPayment('AE', 'merged-part-receipt', paidAt)).toBe(true);
    expect(
      await memory.isClaimOnlyRepaymentInvoice('AE', {
        kind: 'part',
        messageId: 'merged-part-share',
        dayIndex: 0,
        recipientAccountId: 'survivor',
        partIndex: 1,
        units: 100n,
        sats: 100,
      }),
    ).toBe(true);
    expect(
      await memory.settleRepaymentPayment('AE', 'merged-part-receipt', paidAt, {
        kind: 'part',
        messageId: 'merged-part-share',
        dayIndex: 0,
        recipientAccountId: 'survivor',
        partIndex: 1,
        units: 100n,
        sats: 100,
        shareUnits: 200n,
        paidAt,
      }),
    ).toBe(true);
    expect(await memory.listRepaymentParts('merged-part-share')).toEqual([
      expect.objectContaining({ partIndex: 0, units: 100n, sats: 100 }),
      expect.objectContaining({ partIndex: 1, units: 100n, sats: 100 }),
    ]);
    expect(
      await memory.isClaimOnlyRepaymentInvoice('AE', {
        kind: 'part',
        messageId: 'merged-part-share',
        dayIndex: 0,
        recipientAccountId: 'survivor',
        partIndex: 1,
        units: 100n,
        sats: 100,
      }),
    ).toBe(false);

    await memory.markRepaymentPartPaid({
      messageId: 'part-share',
      dayIndex: 0,
      recipientAccountId: 'giver',
      partIndex: 0,
      units: 4n,
      sats: 40,
      shareUnits: 10n,
      paidAt,
    });

    expect(
      await memory.settleRepaymentPayment('AB', 'legacy-receipt', paidAt, {
        kind: 'legacy',
        messageId: 'part-share',
        dayIndex: 0,
        recipientAccountId: 'giver',
        dueSats: 100,
        paidAt,
      }),
    ).toBe(false);
    expect(await memory.zapPaymentReceiptId('ab')).toBeUndefined();
    expect(await memory.listRepayments('part-share')).toEqual([]);

    expect(await memory.claimZapPayment('AF', 'existing-legacy-conflict', paidAt)).toBe(true);
    expect(
      await memory.settleRepaymentPayment('AF', 'existing-legacy-conflict', paidAt, {
        kind: 'legacy',
        messageId: 'part-share',
        dayIndex: 0,
        recipientAccountId: 'giver',
        dueSats: 100,
        paidAt,
      }),
    ).toBe(false);
    expect(await memory.zapPaymentReceiptId('AF')).toBe('existing-legacy-conflict');

    expect(await memory.claimZapPayment('AG', 'existing-part-conflict', paidAt)).toBe(true);
    expect(
      await memory.settleRepaymentPayment('AG', 'existing-part-conflict', paidAt, {
        kind: 'part',
        messageId: 'part-share',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 0,
        units: 5n,
        sats: 50,
        shareUnits: 10n,
        paidAt,
      }),
    ).toBe(false);
    expect(await memory.zapPaymentReceiptId('AG')).toBe('existing-part-conflict');
  });

  it('serializes concurrent repayment reservations and settlements per message', async () => {
    const memory = new InMemoryMessageStore();
    const entered: string[] = [];
    let releaseFirst = (): void => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = memory.withRepaymentLock('m1', 0, 'giver', async () => {
      entered.push('first');
      await firstGate;
      entered.push('first-done');
    });
    const second = memory.withRepaymentLock('m1', 9, 'other-giver', async () => {
      entered.push('second');
    });
    await Promise.resolve();
    expect(entered).toEqual(['first']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(entered).toEqual(['first', 'first-done', 'second']);

    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    const description = 'repayp:0:11111111-1111-4111-8111-111111111111:0:7:10';
    const reserve = (): Promise<string> =>
      memory.withRepaymentLock('m1', 0, 'giver', async (locked) => {
        const existing = await locked.findOkInvoiceByDescription('m1', description);
        if (existing !== undefined) {
          return existing.id;
        }
        const id = crypto.randomUUID();
        await locked.recordInvoiceAttempt({
          id,
          createdAt: paidAt,
          messageId: 'm1',
          payerAccountId: 'author',
          authorAccountId: 'giver',
          amountSats: 7,
          lightningAddress: 'giver@example.test',
          zapRequest: null,
          result: 'ok',
          httpStatus: 200,
          pr: 'lnbc',
          paymentHash: null,
          description,
          descriptionHash: null,
          isNip57Invoice: true,
          lnurlResponse: null,
        });
        return id;
      });
    const reserved = await Promise.all([reserve(), reserve()]);
    expect(new Set(reserved).size).toBe(1);
    expect(await memory.listInvoiceAttemptsForMessage('m1')).toHaveLength(1);

    const settled = await Promise.all([
      memory.markRepaymentPartPaid({
        messageId: 'm2',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 0,
        units: 7n,
        sats: 7,
        shareUnits: 10n,
        paidAt,
      }),
      memory.markRepaymentPartPaid({
        messageId: 'm2',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 1,
        units: 7n,
        sats: 7,
        shareUnits: 10n,
        paidAt,
      }),
    ]);
    expect(settled.filter((part) => part !== undefined)).toHaveLength(1);
    expect(
      (await memory.listRepaymentParts('m2')).reduce((sum, part) => sum + part.units, 0n),
    ).toBe(7n);
  });

  it('keeps a claimed repayment part reserved until its row is visible', async () => {
    const memory = new InMemoryMessageStore();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = memory.withMessageLock('m-claim', async () => gate);
    await Promise.resolve();
    const settled = memory.settleRepaymentPayment(
      'AA',
      'receipt-a',
      new Date('2026-11-11T12:00:00.000Z'),
      {
        kind: 'part',
        messageId: 'm-claim',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 0,
        units: 7n,
        sats: 7,
        shareUnits: 10n,
        paidAt: new Date('2026-11-11T12:00:00.000Z'),
      },
    );
    const observed = memory.withMessageLock('m-claim', async (locked) => ({
      claim: await locked.zapPaymentReceiptId('aa'),
      parts: await locked.listRepaymentParts('m-claim'),
    }));
    release();
    await held;
    expect(await settled).toBe(true);
    expect(await observed).toMatchObject({
      claim: 'receipt-a',
      parts: [{ partIndex: 0, units: 7n }],
    });
  });

  it('queues gift receipt settlement behind the message lock', async () => {
    const memory = new InMemoryMessageStore();
    await memory.create({ ...EARLY, id: 'm-gift-lock' });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = memory.withMessageLock('m-gift-lock', async () => gate);
    await Promise.resolve();

    const recorded = memory.recordZapReceipt('r-gift-lock', 'm-gift-lock', 7, null);
    await Promise.resolve();
    expect((await memory.getById('m-gift-lock'))?.sats).toBe(0);

    release();
    await held;
    expect(await recorded).toBe(true);
    expect((await memory.getById('m-gift-lock'))?.sats).toBe(7);
  });

  it('stamps a gift receipt directly when the message lock is already held', async () => {
    const memory = new InMemoryMessageStore();
    await memory.create({ ...EARLY, id: 'm-gift-held' });

    const recorded = await memory.withMessageLock('m-gift-held', (locked) =>
      locked.recordZapReceipt('r-gift-held', 'm-gift-held', 9, null, true),
    );

    expect(recorded).toBe(true);
    expect((await memory.getById('m-gift-held'))?.sats).toBe(9);
  });

  it('uses one lowercase transaction-scoped Postgres advisory lock per UUID message', async () => {
    const sql = new MockSql();
    sql.transaction = async (run) => run(sql);
    const store = new PostgresMessageStore(sql);
    const result = await store.withRepaymentLock(
      'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      2,
      'giver',
      async (locked) => (locked === store ? 'same' : 'transaction'),
    );
    expect(result).toBe('transaction');
    expect(sql.queries[0]?.text).toMatch(/pg_advisory_xact_lock/);
    expect(sql.queries[0]?.text).toContain('$1::integer');
    expect(sql.queries[0]?.text).toContain('hashtext($2::text)');
    expect(sql.queries[0]?.params).toEqual([21002102, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']);
  });

  it('takes sorted account locks before a nested message lock in distinct namespaces', async () => {
    const sql = new MockSql();
    const tx = new MockSql();
    sql.transaction = async (run) => run(tx);
    const store = new PostgresMessageStore(sql);

    await store.withAccountLocks(
      ['BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      (accountLocked) => accountLocked.withMessageLock('message', async () => undefined),
    );

    expect(tx.queries.map((query) => query.params)).toEqual([
      [21002101, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      [21002101, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      [21002102, 'message'],
    ]);
  });

  it('takes nested account locks on the current transaction-scoped Postgres client', async () => {
    const sql = new MockSql();
    const tx = new MockSql();
    let transactions = 0;
    let nestedTransactions = 0;
    sql.transaction = async (run) => {
      transactions += 1;
      return run(tx);
    };
    tx.transaction = async (run) => {
      nestedTransactions += 1;
      return run(tx);
    };
    const store = new PostgresMessageStore(sql);

    await store.withMessageLock('message', (messageLocked) =>
      messageLocked.withAccountLocks(
        ['BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
        async () => undefined,
      ),
    );

    expect(transactions).toBe(1);
    expect(nestedTransactions).toBe(0);
    expect(tx.queries.map((query) => query.params)).toEqual([
      [21002102, 'message'],
      [21002101, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      [21002101, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    ]);
    expect(tx.queries[1]?.text).toContain('pg_advisory_xact_lock');
    expect(tx.queries[2]?.text).toContain('pg_advisory_xact_lock');
  });

  it('uses the current store when an account-lock SQL port has no transaction', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);

    await expect(store.withAccountLocks([], async (locked) => locked === store)).resolves.toBe(
      true,
    );
    expect(sql.queries).toEqual([]);
  });

  it('queues memory account locks by sorted canonical id', async () => {
    const memory = new InMemoryMessageStore();
    const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const accountB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const order: string[] = [];
    const held = memory.withAccountLocks([accountB, accountA], async () => {
      order.push('first');
      entered();
      await gate;
    });
    await firstEntered;
    const queued = memory.withAccountLocks([accountA.toUpperCase(), accountA], async () => {
      order.push('second');
    });
    await Promise.resolve();
    expect(order).toEqual(['first']);

    release();
    await Promise.all([held, queued]);
    expect(order).toEqual(['first', 'second']);
  });

  it('takes the Postgres message lock before stamping a gift receipt', async () => {
    const sql = new MockSql();
    sql.transaction = async (run) => run(sql);
    sql.queryQueue = [[], [{ event_id: 'r-locked' }]];

    expect(await new PostgresMessageStore(sql).recordZapReceipt('r-locked', 'm1', 7, null)).toBe(
      true,
    );
    expect(sql.queries[0]?.text).toMatch(/pg_advisory_xact_lock/);
    expect(sql.queries[1]?.text).toContain('SELECT clock_timestamp() AS at');
  });

  it('does not reacquire the Postgres message lock when it is already held', async () => {
    const sql = new MockSql();
    sql.queryQueue = [[{ event_id: 'r-already-locked' }]];

    expect(
      await new PostgresMessageStore(sql).recordZapReceipt('r-already-locked', 'm1', 7, null, true),
    ).toBe(true);
    expect(sql.queries).toHaveLength(1);
    expect(sql.queries[0]?.text).toContain('SELECT clock_timestamp() AS at');
    expect(sql.queries[0]?.text).not.toContain('pg_advisory_xact_lock');
  });

  it('stores payer attribution and indexed fiat in the locked receipt statement', async () => {
    const sql = new MockSql();
    sql.queryQueue = [[{ event_id: 'r-atomic' }]];
    const ingest: ZapIngestRow = {
      id: '11111111-1111-4111-8111-111111111111',
      createdAt: new Date('2026-11-12T12:00:00.000Z'),
      receiptId: 'r-atomic',
      noteEventId: 'note',
      messageId: '22222222-2222-4222-8222-222222222222',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      receiptPubkey: 'aa'.repeat(32),
      receipt: { id: 'r-atomic' },
      amountUsd: '0.21',
      amountChf: null,
      amountEur: null,
      amountPhp: null,
    };

    await expect(
      new PostgresMessageStore(sql).recordZapReceipt(
        'r-atomic',
        '22222222-2222-4222-8222-222222222222',
        21,
        { usd: '0.21', chf: null, eur: null, php: null },
        true,
        {
          payerAccountId: '33333333-3333-4333-8333-333333333333',
          comment: 'Thanks',
          ingest,
          recordIngest: () => Promise.resolve(),
        },
      ),
    ).resolves.toBe(true);
    expect(sql.queries[0]?.text).toContain('payer_account_id, comment');
    expect(sql.queries[0]?.text).toContain('INSERT INTO nostr_zap_ingest');
    expect(sql.queries[0]?.text).toContain('$10::uuid');
    expect(sql.queries[0]?.params).toContain('33333333-3333-4333-8333-333333333333');
    expect(sql.queries[0]?.params).toContain(ingest.id);
  });

  it('distinguishes an atomic ingest query failure from a plain receipt failure', async () => {
    const sql = new MockSql();
    const failure = new Error('receipt query failed');
    sql.queryError = failure;
    const store = new PostgresMessageStore(sql);

    await expect(store.recordZapReceipt('plain', 'm1', 1, null, true)).rejects.toBe(failure);
    await expect(
      store.recordZapReceipt('atomic', 'm1', 1, null, true, {
        ingest: {
          id: '11111111-1111-4111-8111-111111111111',
          createdAt: new Date('2026-11-12T12:00:00.000Z'),
          receiptId: 'atomic',
          noteEventId: 'note',
          messageId: '22222222-2222-4222-8222-222222222222',
          outcome: 'indexed',
          reason: null,
          amountSats: 1,
          receiptPubkey: null,
          receipt: { id: 'atomic' },
        },
        recordIngest: () => Promise.resolve(),
      }),
    ).rejects.toBeInstanceOf(ZapIngestRecordError);
  });

  it('lists stored repayments and records a share once', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        day_index: 0,
        recipient_account_id: 'giver',
        due_sats: '10',
        paid_at: '2026-09-27T00:00:00.000Z',
      },
      {
        day_index: 1,
        recipient_account_id: 'giver',
        due_sats: 1,
        paid_at: new Date('2026-09-28T00:00:00.000Z'),
      },
    ];
    const postgres = new PostgresMessageStore(sql);
    const rows = await postgres.listRepayments('m1');
    expect(rows[0]).toEqual({
      dayIndex: 0,
      recipientAccountId: 'giver',
      dueSats: 10,
      paidAt: new Date('2026-09-27T00:00:00.000Z'),
    });
    expect(rows[1]?.paidAt).toEqual(new Date('2026-09-28T00:00:00.000Z'));
    expect(sql.queries[0]?.text).toMatch(/FROM message_repayment/);
    await postgres.markRepaymentPaid({
      messageId: 'm1',
      dayIndex: 0,
      recipientAccountId: 'giver',
      dueSats: 10,
      paidAt: new Date('2026-09-27T00:00:00.000Z'),
    });
    expect(sql.queries[1]?.text).toMatch(/INSERT INTO message_repayment/);
    expect(sql.queries[1]?.text).toMatch(/ON CONFLICT/);
    expect(sql.queries[1]?.text).toMatch(/RETURNING due_sats/);
    const memory = new InMemoryMessageStore();
    const paidAt = new Date('2026-09-27T00:00:00.000Z');
    await memory.markRepaymentPaid({
      messageId: 'm1',
      dayIndex: 0,
      recipientAccountId: 'giver',
      dueSats: 10,
      paidAt,
    });
    await memory.markRepaymentPaid({
      messageId: 'm1',
      dayIndex: 0,
      recipientAccountId: 'other',
      dueSats: 1,
      paidAt,
    });
    await memory.markRepaymentPaid({
      messageId: 'm1',
      dayIndex: 0,
      recipientAccountId: 'giver',
      dueSats: 99,
      paidAt: new Date('2026-09-28T00:00:00.000Z'),
    });
    const stored = await memory.listRepayments('m1');
    expect(stored).toHaveLength(2);
    expect(stored.find((row) => row.recipientAccountId === 'giver')?.dueSats).toBe(10);
    await memory.recordZapReceipt('r-bad', 'm1', 21, null);
    await memory.updateZapReceiptGift('r-bad', { payerAccountId: 'giver' });
    await memory.recordZapIngest({
      id: 'zi-bad',
      createdAt: paidAt,
      receiptId: 'r-bad',
      noteEventId: null,
      messageId: 'm1',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      amountUsd: 'nope',
      amountChf: '1.00',
      amountEur: '1.00',
      amountPhp: '1.00',
      receiptPubkey: null,
      receipt: { id: 'r-bad', kind: 9735 },
    });
    expect(await memory.listCreditPayers('m1')).toEqual([
      { accountId: 'giver', sats: 21, usd: null, chf: '1.00', eur: '1.00', php: '1.00' },
    ]);
    await memory.recordZapReceipt('r-a', 'm2', 21, null);
    await memory.updateZapReceiptGift('r-a', { payerAccountId: 'giver' });
    await memory.recordZapIngest({
      id: 'zi-a',
      createdAt: paidAt,
      receiptId: 'r-a',
      noteEventId: null,
      messageId: 'm2',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      amountUsd: 'nope',
      amountChf: '1.00',
      amountEur: null,
      amountPhp: null,
      receiptPubkey: null,
      receipt: { id: 'r-a', kind: 9735 },
    });
    await memory.recordZapReceipt('r-b', 'm2', 21, null);
    await memory.updateZapReceiptGift('r-b', { payerAccountId: 'giver' });
    await memory.recordZapIngest({
      id: 'zi-b',
      createdAt: paidAt,
      receiptId: 'r-b',
      noteEventId: null,
      messageId: 'm2',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      amountUsd: '1.00',
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      receiptPubkey: null,
      receipt: { id: 'r-b', kind: 9735 },
    });
    await memory.recordZapReceipt('r-c', 'm2', 21, null);
    await memory.updateZapReceiptGift('r-c', { payerAccountId: 'giver' });
    await memory.recordZapIngest({
      id: 'zi-c',
      createdAt: paidAt,
      receiptId: 'r-c',
      noteEventId: null,
      messageId: 'm2',
      outcome: 'indexed',
      reason: null,
      amountSats: 21,
      amountUsd: '2.00',
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      receiptPubkey: null,
      receipt: { id: 'r-c', kind: 9735 },
    });
    expect(await memory.listCreditPayers('m2')).toEqual([
      { accountId: 'giver', sats: 63, usd: '3.00', chf: '1.00', eur: null, php: null },
    ]);
  });

  it('listCreditPayers sums sats and recorded fiat', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        account_id: 'giver',
        sats: '21',
        usd: '0.01',
        chf: null,
        eur: null,
        php: null,
      },
    ];
    const store = new PostgresMessageStore(sql);
    expect(await store.listCreditPayers('m1')).toEqual([
      { accountId: 'giver', sats: 21, usd: '0.01', chf: null, eur: null, php: null },
    ]);
    expect(sql.queries[0]?.text).toMatch(/nostr_zap_ingest/);
    expect(sql.queries[0]?.text).toMatch(/recorded_at <= m.goal_funded_at/);
    expect(sql.queries[0]?.text).toContain('SUM(i.fiat_usd)::text');
    expect(sql.queries[0]?.text).not.toContain('COUNT(i.fiat_usd) = COUNT(*)');
    expect(sql.queries[0]?.text).toContain("outcome = 'indexed'");
    expect(sql.queries[0]?.text).toContain('message_id = r.message_id');
    expect(sql.queries[0]?.text).toContain('ORDER BY created_at ASC, id ASC');
    expect(sql.queries[0]?.text).not.toContain('ORDER BY created_at DESC');
  });

  it('listCreditPayers keeps the oldest indexed ingest on the same note', async () => {
    const memory = new InMemoryMessageStore();
    const ingest = async (
      id: string,
      receiptId: string,
      createdAt: string,
      messageId: string,
      amount: string,
    ): Promise<void> => {
      await memory.recordZapIngest({
        id,
        createdAt: new Date(createdAt),
        receiptId,
        noteEventId: null,
        messageId,
        outcome: 'indexed',
        reason: null,
        amountSats: 21,
        amountUsd: amount,
        amountChf: amount,
        amountEur: amount,
        amountPhp: amount,
        receiptPubkey: null,
        receipt: { id: receiptId, kind: 9735 },
      });
    };
    await memory.recordZapReceipt('r1', 'm1', 21, null);
    await memory.updateZapReceiptGift('r1', { payerAccountId: 'giver' });
    await ingest('zi-other', 'r1', '2026-05-01T00:00:00.000Z', 'other-note', '9.99');
    await ingest('zi-new', 'r1', '2026-06-02T00:00:00.000Z', 'm1', '1.00');
    await ingest('zi-old', 'r1', '2026-06-01T00:00:00.000Z', 'm1', '4.50');
    expect(await memory.listCreditPayers('m1')).toEqual([
      { accountId: 'giver', sats: 21, usd: '4.50', chf: '4.50', eur: '4.50', php: '4.50' },
    ]);
    await memory.recordZapReceipt('r-tie', 'm-tie', 8, null);
    await memory.updateZapReceiptGift('r-tie', { payerAccountId: 'giver' });
    const tiedAt = '2026-06-05T00:00:00.000Z';
    await ingest('zi-b', 'r-tie', tiedAt, 'm-tie', '9.00');
    await ingest('zi-a', 'r-tie', tiedAt, 'm-tie', '3.25');
    expect(await memory.listCreditPayers('m-tie')).toEqual([
      { accountId: 'giver', sats: 8, usd: '3.25', chf: '3.25', eur: '3.25', php: '3.25' },
    ]);
  });

  it('listCreditPayers and listLoanLedger share the oldest indexed amount', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'loan',
      accountId: 'author',
      goalSats: 500,
      goalRepayable: true,
    });
    await store.recordZapReceipt('r-grant', 'loan', 100, null);
    await store.updateZapReceiptGift('r-grant', { payerAccountId: 'payer' });
    const ingest = async (id: string, createdAt: string, amount: string): Promise<void> => {
      await store.recordZapIngest({
        id,
        createdAt: new Date(createdAt),
        receiptId: 'r-grant',
        noteEventId: null,
        messageId: 'loan',
        outcome: 'indexed',
        reason: null,
        amountSats: 100,
        amountUsd: amount,
        amountChf: amount,
        amountEur: amount,
        amountPhp: amount,
        receiptPubkey: null,
        receipt: { id: 'r-grant', kind: 9735 },
      });
    };
    await ingest('zi-new', '2026-06-02T00:00:00.000Z', '1.00');
    await ingest('zi-old', '2026-06-01T00:00:00.000Z', '4.50');
    expect(await store.listCreditPayers('loan')).toEqual([
      { accountId: 'payer', sats: 100, usd: '4.50', chf: '4.50', eur: '4.50', php: '4.50' },
    ]);
    const grant = (await store.listLoanLedger('payer')).find((row) => row.kind === 'grant');
    expect(grant).toMatchObject({
      sats: 100,
      amountUsd: '4.50',
      amountChf: '4.50',
      amountEur: '4.50',
      amountPhp: '4.50',
    });
  });

  it('previews Postgres close cents per payer from each gift snapshot', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        account_id: 'giver-a',
        sats: '100',
        usd: '1.00',
        chf: '3.00',
        eur: '5.00',
        php: '7.00',
      },
      {
        account_id: 'giver-b',
        sats: '100',
        usd: '2.00',
        chf: '4.00',
        eur: '6.00',
        php: '8.00',
      },
      {
        account_id: 'giver-missing',
        sats: '100',
        usd: null,
        chf: null,
        eur: null,
        php: null,
      },
      {
        account_id: 'giver-invalid',
        sats: '100',
        usd: 'invalid',
        chf: 'invalid',
        eur: 'invalid',
        php: 'invalid',
      },
    ];
    const through = new Date('2026-11-11T12:00:00.000Z');
    const store = new PostgresMessageStore(sql);
    for (const [currency, first, second] of [
      ['USD', 100n, 200n],
      ['CHF', 300n, 400n],
      ['EUR', 500n, 600n],
      ['PHP', 700n, 800n],
    ] as const) {
      expect(await store.previewCreditPayerSnapshot('credit', currency, through)).toEqual([
        { accountId: 'giver-a', sats: 100, units: first },
        { accountId: 'giver-b', sats: 100, units: second },
        { accountId: 'giver-missing', sats: 100, units: 0n },
        { accountId: 'giver-invalid', sats: 100, units: 0n },
      ]);
    }
    expect(sql.queries[0]?.params).toEqual(['credit', false, false, through, false]);
    expect(sql.queries[0]?.text).toContain('GROUP BY r.payer_account_id');
    expect(sql.queries[0]?.text).toContain('ORDER BY created_at ASC, id ASC');
    expect(sql.queries[0]?.text).not.toContain('ORDER BY created_at DESC');
    expect(sql.queries[0]?.text).not.toContain('goal_amount');

    const anonymousSql = new MockSql();
    anonymousSql.nextRows = [
      {
        account_id: null,
        sats: '4',
        usd: '0.04',
        chf: null,
        eur: null,
        php: null,
      },
    ];
    expect(
      await new PostgresMessageStore(anonymousSql).previewCreditPayerSnapshot(
        'credit',
        'USD',
        through,
        true,
      ),
    ).toEqual([{ accountId: '', sats: 4, units: 4n }]);
    expect(anonymousSql.queries[0]?.params).toEqual(['credit', false, false, through, true]);
    expect(anonymousSql.queries[0]?.text).toContain(
      '$5::boolean OR r.payer_account_id IS NOT NULL',
    );

    const closedSql = new MockSql();
    closedSql.nextRows = [];
    await new PostgresMessageStore(closedSql).previewCreditPayerSnapshot('credit', 'USD', 'closed');
    expect(closedSql.queries[0]?.params).toEqual(['credit', false, true, null, false]);
    expect(closedSql.queries[0]?.text).toContain('r.recorded_at <= m.goal_closed_at');
  });

  it('ignores a gift that arrives after the credit has filled', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'filled',
      goalSats: 10,
      goalRepayable: true,
      goalTermDays: 2,
    });
    expect(await store.recordZapReceipt('fund', 'filled', 10, null)).toBe(true);
    await store.updateZapReceiptGift('fund', { payerAccountId: 'giver' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await store.recordZapReceipt('later', 'filled', 7, null)).toBe(true);
    await store.updateZapReceiptGift('later', { payerAccountId: 'giver' });
    expect(await store.recordZapReceipt('stray', 'filled', 3, null)).toBe(true);
    expect(await store.listCreditPayers('filled')).toEqual([
      { accountId: 'giver', sats: 10, usd: null, chf: null, eur: null, php: null },
    ]);
    expect(await store.sumUnassignedCreditSats('filled')).toBe(0);
    expect(await store.sumUnassignedCreditSats('filled', true)).toBe(3);
  });

  it('keeps an external zap gift recorded after close out of the repayment debt', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'closed',
      goalSats: 100,
      goalRepayable: true,
      goalTermDays: 2,
    });
    const closed = await store.closeCredit('closed', new Date(0));
    expect(closed?.fundedAt).toEqual(new Date(0));

    expect(await store.recordZapReceipt('after-close', 'closed', 7, null)).toBe(true);
    await store.updateZapReceiptGift('after-close', { payerAccountId: 'giver' });

    expect((await store.getById('closed'))?.sats).toBe(7);
    expect(await store.listCreditPayers('closed')).toEqual([]);
    expect(await store.sumUnassignedCreditSats('closed')).toBe(0);
  });

  it('freezes only collected fiat cents on an early close, including missing snapshots', async () => {
    for (const [id, delta, expected] of [
      ['priced-close', { usd: '1.00', chf: null, eur: null, php: null }, '1.00'],
      ['missing-close', null, '0.00'],
    ] as const) {
      const store = new InMemoryMessageStore();
      await store.create({
        ...EARLY,
        id,
        goalSats: 100,
        goalCurrency: 'USD',
        goalAmount: '10.00',
        goalRepayable: true,
        goalTermDays: 1,
      });
      await store.recordZapReceipt(`${id}-gift`, id, 10, delta);
      await store.updateZapReceiptGift(`${id}-gift`, { payerAccountId: 'giver' });
      await store.closeCredit(id, new Date('2099-01-01T00:00:00.000Z'));
      expect(await store.listCreditPayers(id)).toEqual([
        { accountId: 'giver', sats: 10, usd: expected, chf: null, eur: null, php: null },
      ]);
      expect(await store.listLoanLedger('giver')).toHaveLength(expected === '0.00' ? 0 : 1);
    }
  });

  it('freezes each giver at their own gift-time cents without redistributing missing cents', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'exact-close',
      goalSats: 1_000,
      goalCurrency: 'USD',
      goalAmount: '9.00',
      goalRepayable: true,
      goalTermDays: 1,
    });
    for (const [receiptId, accountId, usd] of [
      ['gift-a', 'giver-a', '1.00'],
      ['gift-b', 'giver-b', '2.00'],
      ['gift-missing', 'giver-missing', null],
    ] as const) {
      await store.recordZapReceipt(
        receiptId,
        'exact-close',
        100,
        usd === null ? null : { usd, chf: null, eur: null, php: null },
      );
      await store.updateZapReceiptGift(receiptId, { payerAccountId: accountId });
      await store.recordZapIngest({
        id: `ingest-${receiptId}`,
        createdAt: new Date('2026-11-11T10:00:00.000Z'),
        receiptId,
        noteEventId: null,
        messageId: 'exact-close',
        outcome: 'indexed',
        reason: null,
        amountSats: 100,
        amountUsd: usd,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        receiptPubkey: null,
        receipt: {},
      });
    }
    await store.closeCredit('exact-close', new Date('2099-01-01T00:00:00.000Z'));
    expect(await store.listCreditPayers('exact-close')).toEqual([
      { accountId: 'giver-a', sats: 100, usd: '1.00', chf: null, eur: null, php: null },
      { accountId: 'giver-b', sats: 100, usd: '2.00', chf: null, eur: null, php: null },
      {
        accountId: 'giver-missing',
        sats: 100,
        usd: '0.00',
        chf: null,
        eur: null,
        php: null,
      },
    ]);
  });

  it('uses zero frozen cents when a receipt payer is attributed after early close', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'late-payer-close',
      goalSats: 1_000,
      goalCurrency: 'USD',
      goalAmount: '9.00',
      goalRepayable: true,
      goalTermDays: 1,
    });
    await store.recordZapReceipt('late-payer-gift', 'late-payer-close', 100, {
      usd: '1.00',
      chf: null,
      eur: null,
      php: null,
    });
    await store.closeCredit('late-payer-close', new Date('2099-01-01T00:00:00.000Z'));
    await store.updateZapReceiptGift('late-payer-gift', { payerAccountId: 'giver' });

    expect(await store.listCreditPayers('late-payer-close')).toEqual([
      { accountId: 'giver', sats: 100, usd: '0.00', chf: null, eur: null, php: null },
    ]);
    expect(await store.listLoanLedger('giver')).toEqual([]);
  });

  it('marks debt frozen only for an early fiat close', async () => {
    const sql = new MockSql();
    sql.queryQueue = [
      [
        {
          goal_funded_at: new Date('2026-11-11T12:00:00.000Z'),
          goal_closed_at: new Date('2026-11-11T12:00:00.000Z'),
        },
      ],
    ];
    await new PostgresMessageStore(sql).closeCredit(
      'btc-credit',
      new Date('2026-11-11T12:00:00.000Z'),
    );
    const update = sql.queries.find((query) => query.text.includes('goal_debt_frozen'))?.text ?? '';
    expect(update).toMatch(
      /goal_funded_at IS NULL\s+AND goal_currency IN \('USD','CHF','EUR','PHP'\)/,
    );
  });

  it('listLoanLedger returns identified grants and repayments for payer and author', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'loan',
      accountId: 'author',
      goalSats: 100,
      goalRepayable: true,
    });
    await store.recordZapReceipt('r-grant', 'loan', 100, null);
    await store.updateZapReceiptGift('r-grant', { payerAccountId: 'payer' });
    const payerRows = await store.listLoanLedger('payer');
    expect(payerRows).toHaveLength(1);
    expect(payerRows[0]).toMatchObject({
      sats: 100,
      owed: false,
      credit: true,
      kind: 'grant',
    });
    expect(payerRows[0]?.at).toBeInstanceOf(Date);
    const authorRows = await store.listLoanLedger('author');
    expect(authorRows).toHaveLength(1);
    expect(authorRows[0]).toMatchObject({
      sats: 100,
      owed: true,
      credit: false,
      kind: 'grant',
    });
    const selfStore = new InMemoryMessageStore();
    await selfStore.create({
      ...EARLY,
      id: 'self-loan',
      accountId: 'same',
      goalSats: 100,
      goalRepayable: true,
    });
    await selfStore.recordZapReceipt('r-self', 'self-loan', 100, null);
    await selfStore.updateZapReceiptGift('r-self', { payerAccountId: 'same' });
    const both = await selfStore.listLoanLedger('same');
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ owed: true, credit: true, kind: 'grant', sats: 100 });
  });

  it('listLoanLedger omits non-repayable and anonymous receipts', async () => {
    const store = new InMemoryMessageStore();
    await store.create({ ...EARLY, id: 'gift', accountId: 'author', goalSats: 100 });
    await store.recordZapReceipt('r-gift', 'gift', 100, null);
    await store.updateZapReceiptGift('r-gift', { payerAccountId: 'payer' });
    expect(await store.listLoanLedger('payer')).toEqual([]);
    expect(await store.listLoanLedger('author')).toEqual([]);
    await store.create({
      ...EARLY,
      id: 'loan',
      accountId: 'author',
      goalSats: 100,
      goalRepayable: true,
    });
    await store.recordZapReceipt('r-anon', 'loan', 50, null);
    expect(await store.listLoanLedger('author')).toEqual([]);
    expect(await store.listLoanLedger('anyone')).toEqual([]);
  });

  it('listLoanLedger ignores a gift that arrives after the credit has filled', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'filled',
      accountId: 'author',
      goalSats: 100,
      goalRepayable: true,
      goalTermDays: 2,
    });
    expect(await store.recordZapReceipt('fund', 'filled', 100, null)).toBe(true);
    await store.updateZapReceiptGift('fund', { payerAccountId: 'payer' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await store.recordZapReceipt('later', 'filled', 50, null)).toBe(true);
    await store.updateZapReceiptGift('later', { payerAccountId: 'payer' });
    const payerRows = await store.listLoanLedger('payer');
    expect(payerRows).toHaveLength(1);
    expect(payerRows[0]?.sats).toBe(100);
    const authorRows = await store.listLoanLedger('author');
    expect(authorRows).toHaveLength(1);
    expect(authorRows[0]).toMatchObject({
      sats: 100,
      owed: true,
      credit: false,
      kind: 'grant',
    });
  });

  it('listLoanLedger includes repayments without a freeze', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'loan',
      accountId: 'author',
      goalSats: 100,
      goalRepayable: true,
    });
    await store.recordZapReceipt('r-grant', 'loan', 100, null);
    await store.updateZapReceiptGift('r-grant', { payerAccountId: 'payer' });
    const paidAt = new Date('2026-09-28T00:00:00.000Z');
    await store.markRepaymentPaid({
      messageId: 'loan',
      dayIndex: 0,
      recipientAccountId: 'payer',
      dueSats: 40,
      paidAt,
    });
    const payerRows = await store.listLoanLedger('payer');
    expect(payerRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'grant', credit: true, owed: false, sats: 100 }),
        expect.objectContaining({
          kind: 'repayment',
          credit: true,
          owed: false,
          sats: 40,
          at: paidAt,
        }),
      ]),
    );
    const authorRows = await store.listLoanLedger('author');
    expect(authorRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'grant', owed: true, credit: false, sats: 100 }),
        expect.objectContaining({
          kind: 'repayment',
          owed: true,
          credit: false,
          sats: 40,
          at: paidAt,
        }),
      ]),
    );
  });

  it('listLoanLedger counts a part-based share from its canonical part rows only', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'part-loan',
      accountId: 'author',
      goalSats: 10,
      goalRepayable: true,
      goalTermDays: 1,
    });
    const paidAt = new Date('2026-09-28T00:00:00.000Z');
    await store.markRepaymentPartPaid({
      messageId: 'part-loan',
      dayIndex: 0,
      recipientAccountId: 'payer',
      partIndex: 0,
      units: 10n,
      sats: 7,
      shareUnits: 10n,
      paidAt,
    });
    // A legacy settlement arriving after a part must not create a second
    // canonical source for the same share.
    await store.markRepaymentPaid({
      messageId: 'part-loan',
      dayIndex: 0,
      recipientAccountId: 'payer',
      dueSats: 10,
      paidAt,
    });
    expect(await store.listLoanLedger('payer')).toEqual([
      expect.objectContaining({ kind: 'repayment', sats: 7, credit: true }),
    ]);
  });

  it('listLoanLedger keeps an open note grant and skips unrelated accounts', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'loan',
      accountId: 'author',
      goalSats: 200,
      goalRepayable: true,
    });
    await store.recordZapReceipt('r-grant', 'loan', 40, null);
    await store.updateZapReceiptGift('r-grant', { payerAccountId: 'payer' });
    const payerRows = await store.listLoanLedger('payer');
    expect(payerRows).toHaveLength(1);
    expect(payerRows[0]).toMatchObject({
      sats: 40,
      kind: 'grant',
      credit: true,
      owed: false,
    });
    expect(await store.listLoanLedger('stranger')).toEqual([]);
  });

  it('listLoanLedger skips repayments for a missing note or unrelated account', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'loan',
      accountId: 'author',
      goalSats: 200,
      goalRepayable: true,
    });
    await store.recordZapReceipt('r-grant', 'loan', 40, null);
    await store.updateZapReceiptGift('r-grant', { payerAccountId: 'payer' });
    const paidAt = new Date('2026-09-28T00:00:00.000Z');
    await store.markRepaymentPaid({
      messageId: 'missing-note',
      dayIndex: 0,
      recipientAccountId: 'payer',
      dueSats: 10,
      paidAt,
    });
    expect(await store.listLoanLedger('payer')).toEqual([
      expect.objectContaining({ kind: 'grant', credit: true, owed: false, sats: 40 }),
    ]);
    await store.markRepaymentPaid({
      messageId: 'loan',
      dayIndex: 0,
      recipientAccountId: 'payer',
      dueSats: 10,
      paidAt,
    });
    expect(await store.listLoanLedger('stranger')).toEqual([]);
    const payerRows = await store.listLoanLedger('payer');
    expect(payerRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'grant', credit: true, owed: false, sats: 40 }),
        expect.objectContaining({
          kind: 'repayment',
          credit: true,
          owed: false,
          sats: 10,
          at: paidAt,
        }),
      ]),
    );
    const authorRows = await store.listLoanLedger('author');
    expect(authorRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'grant', owed: true, credit: false, sats: 40 }),
        expect.objectContaining({
          kind: 'repayment',
          owed: true,
          credit: false,
          sats: 10,
          at: paidAt,
        }),
      ]),
    );
  });

  it('listLoanLedger copies the oldest indexed ingest fiat on the same note and nulls a repayment', async () => {
    const store = new InMemoryMessageStore();
    await store.create({
      ...EARLY,
      id: 'loan',
      accountId: 'author',
      goalSats: 500,
      goalRepayable: true,
    });
    const ingest = async (
      id: string,
      receiptId: string,
      createdAt: string,
      outcome: 'indexed' | 'rejected',
      amounts: {
        amountUsd?: string | null;
        amountChf?: string | null;
        amountEur?: string | null;
        amountPhp?: string | null;
      },
      messageId = 'loan',
    ): Promise<void> => {
      await store.recordZapIngest({
        id,
        createdAt: new Date(createdAt),
        receiptId,
        noteEventId: null,
        messageId,
        outcome,
        reason: null,
        amountSats: 100,
        receiptPubkey: null,
        receipt: { id: receiptId, kind: 9735 },
        ...amounts,
      });
    };
    await store.recordZapReceipt('r-grant', 'loan', 100, null);
    await store.updateZapReceiptGift('r-grant', { payerAccountId: 'payer' });
    await ingest('zi-old', 'r-grant', '2026-06-01T00:00:00.000Z', 'indexed', {
      amountUsd: '8.00',
      amountChf: '9.00',
      amountEur: '7.00',
      amountPhp: '6.00',
    });
    await ingest('zi-new', 'r-grant', '2026-06-02T00:00:00.000Z', 'indexed', {
      amountUsd: null,
      amountChf: '1.25',
      amountEur: '2.00',
      amountPhp: '3.50',
    });
    await ingest(
      'zi-other',
      'r-grant',
      '2026-05-01T00:00:00.000Z',
      'indexed',
      {
        amountUsd: '9.99',
        amountChf: '9.99',
        amountEur: '9.99',
        amountPhp: '9.99',
      },
      'other-note',
    );
    await store.recordZapReceipt('r-bare', 'loan', 10, null);
    await store.updateZapReceiptGift('r-bare', { payerAccountId: 'payer' });
    await store.recordZapReceipt('r-rej', 'loan', 5, null);
    await store.updateZapReceiptGift('r-rej', { payerAccountId: 'payer' });
    await ingest('zi-rej', 'r-rej', '2026-06-03T00:00:00.000Z', 'rejected', {
      amountUsd: '4.00',
      amountChf: '4.00',
      amountEur: '4.00',
      amountPhp: '4.00',
    });
    await store.recordZapReceipt('r-keep', 'loan', 7, null);
    await store.updateZapReceiptGift('r-keep', { payerAccountId: 'payer' });
    await ingest('zi-keep-rej', 'r-keep', '2026-05-15T00:00:00.000Z', 'rejected', {
      amountUsd: '9.00',
      amountChf: '9.00',
      amountEur: '9.00',
      amountPhp: '9.00',
    });
    await ingest('zi-keep-old', 'r-keep', '2026-06-01T00:00:00.000Z', 'indexed', {
      amountUsd: '4.00',
      amountChf: '4.00',
      amountEur: '4.00',
      amountPhp: '4.00',
    });
    await store.recordZapReceipt('r-tie', 'loan', 3, null);
    await store.updateZapReceiptGift('r-tie', { payerAccountId: 'payer' });
    const tiedAt = '2026-06-05T00:00:00.000Z';
    await ingest('zi-a', 'r-tie', tiedAt, 'indexed', {
      amountUsd: '1.00',
      amountChf: '1.00',
      amountEur: '1.00',
      amountPhp: '1.00',
    });
    await ingest('zi-b', 'r-tie', tiedAt, 'indexed', {
      amountUsd: '2.00',
      amountChf: '2.00',
      amountEur: '2.00',
      amountPhp: '2.00',
    });
    await store.recordZapReceipt('r-late', 'loan', 11, null);
    await store.updateZapReceiptGift('r-late', { payerAccountId: 'payer' });
    await ingest('zi-late', 'r-late', '2026-06-08T00:00:00.000Z', 'indexed', {
      amountUsd: '5.00',
      amountChf: '5.00',
      amountEur: '5.00',
      amountPhp: '5.00',
    });
    await ingest('zi-early', 'r-late', '2026-06-01T00:00:00.000Z', 'indexed', {
      amountUsd: '1.00',
      amountChf: '1.00',
      amountEur: '1.00',
      amountPhp: '1.00',
    });
    await store.recordZapReceipt('r-tie-lose', 'loan', 13, null);
    await store.updateZapReceiptGift('r-tie-lose', { payerAccountId: 'payer' });
    const loseAt = '2026-06-09T00:00:00.000Z';
    await ingest('zi-m', 'r-tie-lose', loseAt, 'indexed', {
      amountUsd: '2.00',
      amountChf: '2.00',
      amountEur: '2.00',
      amountPhp: '2.00',
    });
    await ingest('zi-l', 'r-tie-lose', loseAt, 'indexed', {
      amountUsd: '1.00',
      amountChf: '1.00',
      amountEur: '1.00',
      amountPhp: '1.00',
    });
    await store.recordZapReceipt('r-gap', 'loan', 17, null);
    await store.updateZapReceiptGift('r-gap', { payerAccountId: 'payer' });
    await ingest('zi-gap-old', 'r-gap', '2026-06-01T00:00:00.000Z', 'indexed', {
      amountUsd: '8.00',
      amountChf: null,
      amountEur: '7.00',
      amountPhp: null,
    });
    await ingest('zi-gap-new', 'r-gap', '2026-06-07T00:00:00.000Z', 'indexed', {
      amountUsd: null,
      amountChf: '1.25',
      amountEur: '2.00',
      amountPhp: '3.50',
    });
    const paidAt = new Date('2026-06-06T00:00:00.000Z');
    await store.markRepaymentPaid({
      messageId: 'loan',
      dayIndex: 0,
      recipientAccountId: 'payer',
      dueSats: 40,
      paidAt,
    });
    const rows = await store.listLoanLedger('payer');
    const bySats = (sats: number, kind: 'grant' | 'repayment'): (typeof rows)[number] => {
      const found = rows.find((row) => row.sats === sats && row.kind === kind);
      if (found === undefined) {
        throw new Error(`missing ${kind} ${sats}`);
      }
      return found;
    };
    expect(bySats(100, 'grant')).toMatchObject({
      amountUsd: '8.00',
      amountChf: '9.00',
      amountEur: '7.00',
      amountPhp: '6.00',
    });
    expect(bySats(10, 'grant')).toMatchObject({
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
    });
    expect(bySats(5, 'grant')).toMatchObject({
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
    });
    expect(bySats(7, 'grant')).toMatchObject({
      amountUsd: '4.00',
      amountChf: '4.00',
      amountEur: '4.00',
      amountPhp: '4.00',
    });
    expect(bySats(3, 'grant')).toMatchObject({
      amountUsd: '1.00',
      amountChf: '1.00',
      amountEur: '1.00',
      amountPhp: '1.00',
    });
    expect(bySats(11, 'grant')).toMatchObject({
      amountUsd: '1.00',
      amountChf: '1.00',
      amountEur: '1.00',
      amountPhp: '1.00',
    });
    expect(bySats(13, 'grant')).toMatchObject({
      amountUsd: '1.00',
      amountChf: '1.00',
      amountEur: '1.00',
      amountPhp: '1.00',
    });
    expect(bySats(17, 'grant')).toMatchObject({
      amountUsd: '8.00',
      amountChf: null,
      amountEur: '7.00',
      amountPhp: null,
    });
    expect(bySats(40, 'repayment')).toMatchObject({
      kind: 'repayment',
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      at: paidAt,
    });
  });

  it('listLoanLedger maps one Postgres UNION ALL query', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        at: '2026-06-01T12:00:00.000Z',
        sats: '100',
        owed: false,
        credit: true,
        kind: 'grant',
      },
      {
        at: new Date('2026-06-02T15:00:00.000Z'),
        sats: '40',
        owed: true,
        credit: false,
        kind: 'repayment',
      },
    ];
    const postgres = new PostgresMessageStore(sql);
    const rows = await postgres.listLoanLedger('acc');
    expect(rows).toEqual([
      {
        at: new Date('2026-06-01T12:00:00.000Z'),
        sats: 100,
        owed: false,
        credit: true,
        kind: 'grant',
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      },
      {
        at: new Date('2026-06-02T15:00:00.000Z'),
        sats: 40,
        owed: true,
        credit: false,
        kind: 'repayment',
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      },
    ]);
    expect(sql.queries).toHaveLength(1);
    expect(sql.queries[0]?.params).toEqual(['acc']);
    const text = sql.queries[0]?.text ?? '';
    expect(text).toMatch(/nostr_zap_receipt/);
    expect(text).toMatch(/goal_repayable/);
    expect(text).toMatch(/payer_account_id IS NOT NULL/);
    expect(text).toMatch(/goal_funded_at IS NULL/);
    expect(text).toMatch(/recorded_at <= m.goal_funded_at/);
    expect(text).not.toMatch(/recorded_at <= COALESCE\(m.goal_closed_at/);
    expect(text).toMatch(/goal_debt_frozen IS NOT TRUE/);
    expect(text).toMatch(/message_credit_payer_snapshot snapshot/);
    expect(text).toMatch(/snapshot\.units > 0/);
    expect(text.match(/\$1(?!::uuid)/g)).toBeNull();
    expect(text).toMatch(/NOT EXISTS[\s\S]*message_repayment_part/);
    expect(text).toMatch(/message_repayment/);
    expect(text).toMatch(/due_sats/);
    expect(text).toContain('LEFT JOIN LATERAL');
    expect(text).toContain("outcome = 'indexed'");
    expect(text).toContain('receipt_id = r.event_id');
    expect(text).toContain('ORDER BY created_at ASC, id ASC');
    expect(text).not.toContain('ORDER BY created_at DESC');
    expect(text).toContain('LIMIT 1');
    expect(text).toContain('i.fiat_usd::text AS amount_usd');
    expect(text).toContain('i.fiat_chf::text AS amount_chf');
    expect(text).toContain('i.fiat_eur::text AS amount_eur');
    expect(text).toContain('i.fiat_php::text AS amount_php');
    expect(text).toContain('NULL::text AS amount_usd');
    expect(text).toContain('NULL::text AS amount_chf');
    expect(text).toContain('NULL::text AS amount_eur');
    expect(text).toContain('NULL::text AS amount_php');
    expect(text).toContain('message_id = r.message_id');
  });

  it('listLoanLedger maps grant ingest fiat and leaves a repayment null', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        at: '2026-06-01T12:00:00.000Z',
        sats: '100',
        owed: 't',
        credit: false,
        kind: 'grant',
        amount_usd: '1.00',
        amount_chf: '2.50',
        amount_eur: null,
        amount_php: 4,
      },
      {
        at: '2026-06-01T13:00:00.000Z',
        sats: 10,
        owed: false,
        credit: 't',
        kind: 'grant',
      },
      {
        at: new Date('2026-06-02T15:00:00.000Z'),
        sats: '40',
        owed: true,
        credit: false,
        kind: 'repayment',
        amount_usd: null,
        amount_chf: null,
        amount_eur: null,
        amount_php: null,
      },
    ];
    const postgres = new PostgresMessageStore(sql);
    expect(await postgres.listLoanLedger('acc')).toEqual([
      {
        at: new Date('2026-06-01T12:00:00.000Z'),
        sats: 100,
        owed: true,
        credit: false,
        kind: 'grant',
        amountUsd: '1.00',
        amountChf: '2.50',
        amountEur: null,
        amountPhp: '4',
      },
      {
        at: new Date('2026-06-01T13:00:00.000Z'),
        sats: 10,
        owed: false,
        credit: true,
        kind: 'grant',
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      },
      {
        at: new Date('2026-06-02T15:00:00.000Z'),
        sats: 40,
        owed: true,
        credit: false,
        kind: 'repayment',
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
      },
    ]);
  });

  it('listOpenConversationZapEventIds maps zap_request e-tags', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      { zap_request: { tags: [['e', 'ab'.repeat(32)]] }, conversation_message_id: 'cm1' },
      {
        zap_request: JSON.stringify({ tags: [['p', 'cc'.repeat(32)]] }),
        conversation_message_id: 'cm2',
      },
      { zap_request: null, conversation_message_id: 'cm3' },
      { zap_request: { tags: [['e', 'ab'.repeat(32)]] }, conversation_message_id: 'cm-dup' },
      { zap_request: { tags: [['e', 'ef'.repeat(32)]] }, conversation_message_id: null },
    ];
    const store = new PostgresMessageStore(sql);
    expect(await store.listOpenConversationZapEventIds()).toEqual([
      { eventId: 'ab'.repeat(32), conversationMessageId: 'cm1' },
      { eventId: 'ab'.repeat(32), conversationMessageId: 'cm-dup' },
    ]);
    expect(sql.queries[0]?.text).toMatch(/conversation_id IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/conversation_message_id IS NOT NULL/);
    expect(sql.queries[0]?.text).toMatch(/NOT EXISTS/);
    expect(sql.queries[0]?.text).toMatch(/conversation_message/);
  });

  it('findOkInvoiceByPr queries ok rows newest first', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'inv-pr',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        message_id: 'm1',
        payer_account_id: 'payer',
        author_account_id: 'auth',
        amount_sats: 21,
        lightning_address: null,
        zap_request: null,
        result: 'ok',
        http_status: 200,
        pr: 'lnbc',
        payment_hash: '11'.repeat(32),
        description: null,
        description_hash: null,
        is_nip57_invoice: true,
        lnurl_response: null,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const found = await store.findOkInvoiceByPr('lnbc');
    expect(sql.queries[0]?.text).toMatch(/pr = \$1 AND result = 'ok'/);
    const description = 'repay:0:11111111-1111-4111-8111-111111111111';
    sql.nextRows = [
      {
        id: 'inv-repay',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        message_id: 'm1',
        payer_account_id: 'payer',
        author_account_id: 'auth',
        amount_sats: 21,
        lightning_address: null,
        zap_request: null,
        result: 'ok',
        http_status: 200,
        pr: 'lnbc-repay',
        payment_hash: '22'.repeat(32),
        description,
        description_hash: null,
        is_nip57_invoice: true,
        lnurl_response: null,
      },
    ];
    expect((await store.findOkInvoiceByDescription('m1', description))?.pr).toBe('lnbc-repay');
    expect(sql.queries[1]?.text).toMatch(/description = \$2 AND result = 'ok'/);
    sql.nextRows = [];
    expect(await store.findOkInvoiceByDescription('m1', description)).toBeUndefined();
    expect(found?.id).toBe('inv-pr');
    expect(await new PostgresMessageStore(new MockSql()).findOkInvoiceByPr('lnbc')).toBeUndefined();
  });

  it('updateZapReceiptGift and listZapReceiptsAwaitingGiftReply talk to SQL', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        event_id: 'r1',
        message_id: 'm1',
        sats: '21',
        payer_account_id: 'payer',
        payer_pubkey: null,
        zap_request_id: null,
        receipt_created_at: null,
        comment: null,
      },
    ];
    const store = new PostgresMessageStore(sql);
    await store.updateZapReceiptGift('r1', { payerAccountId: 'payer', giftReplyId: 'g1' });
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toBe(
      'UPDATE nostr_zap_receipt SET payer_account_id = $2, gift_reply_id = $3 WHERE event_id = $1 AND (payer_account_id IS DISTINCT FROM $2 OR gift_reply_id IS DISTINCT FROM $3)',
    );
    expect(sql.executes[0]?.params).toEqual(['r1', 'payer', 'g1']);
    await store.updateZapReceiptGift('r1', { payerAccountId: null, comment: 'thanks' });
    expect(sql.executes).toHaveLength(2);
    expect(sql.executes[1]?.text).toBe(
      'UPDATE nostr_zap_receipt SET payer_account_id = $2, comment = $3 WHERE event_id = $1 AND (payer_account_id IS DISTINCT FROM $2 OR comment IS DISTINCT FROM $3)',
    );
    expect(sql.executes[1]?.params).toEqual(['r1', null, 'thanks']);
    await store.updateZapReceiptGift('r1', { payerPubkey: '85'.repeat(32) });
    expect(sql.executes).toHaveLength(3);
    expect(sql.executes[2]?.text).toBe(
      'UPDATE nostr_zap_receipt SET payer_pubkey = $2 WHERE event_id = $1 AND (payer_pubkey IS DISTINCT FROM $2)',
    );
    expect(sql.executes[2]?.params).toEqual(['r1', '85'.repeat(32)]);
    const listed = await store.listZapReceiptsAwaitingGiftReply(10);
    expect(sql.queries[0]?.text).toContain('JOIN message_invoice invoice');
    expect(sql.queries[0]?.text).toContain('invoice.heart IS TRUE');
    expect(listed).toEqual([
      {
        receiptEventId: 'r1',
        messageId: 'm1',
        sats: 21,
        payerAccountId: 'payer',
        payerPubkey: null,
        zapRequestId: null,
        receiptCreatedAt: null,
        comment: '',
      },
    ]);
    sql.nextRows = [
      {
        event_id: 'r1',
        message_id: 'm1',
        sats: '21',
        payer_account_id: 'payer',
        payer_pubkey: null,
        zap_request_id: null,
        gift_reply_id: null,
        comment: null,
      },
    ];
    expect(await store.getZapReceiptGift('r1')).toEqual({
      receiptEventId: 'r1',
      messageId: 'm1',
      sats: 21,
      payerAccountId: 'payer',
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
      comment: '',
    });
    sql.nextRows = [
      {
        event_id: 'r1',
        message_id: 'm1',
        sats: '21',
        payer_account_id: 'payer',
        payer_pubkey: null,
        zap_request_id: null,
        gift_reply_id: null,
        comment: 'thanks',
      },
    ];
    expect(await store.getZapReceiptGift('r1')).toEqual({
      receiptEventId: 'r1',
      messageId: 'm1',
      sats: 21,
      payerAccountId: 'payer',
      payerPubkey: null,
      zapRequestId: null,
      giftReplyId: null,
      comment: 'thanks',
    });
    expect(await new PostgresMessageStore(new MockSql()).getZapReceiptGift('x')).toBeUndefined();
    await store.updateZapReceiptGift('r1', { comment: 'thanks' });
    expect(sql.executes.some((e) => e.text.includes('SET comment = $2'))).toBe(true);
    const executesBeforeEmptyPatch = sql.executes.length;
    await store.updateZapReceiptGift('r1', {});
    expect(sql.executes).toHaveLength(executesBeforeEmptyPatch);
  });

  it('lists an external payer receipt awaiting its gift reply through Postgres', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        event_id: 'r-external-gift',
        message_id: 'm1',
        sats: '21',
        payer_account_id: null,
        payer_pubkey: 'aa'.repeat(32),
        zap_request_id: 'request-a',
        receipt_created_at: null,
        comment: 'thanks',
      },
    ];
    const listed = await new PostgresMessageStore(sql).listZapReceiptsAwaitingGiftReply(10);
    expect(sql.queries[0]?.text).toContain(
      'payer_account_id IS NOT NULL OR payer_pubkey IS NOT NULL',
    );
    expect(listed).toEqual([
      {
        receiptEventId: 'r-external-gift',
        messageId: 'm1',
        sats: 21,
        payerAccountId: null,
        payerPubkey: 'aa'.repeat(32),
        zapRequestId: 'request-a',
        receiptCreatedAt: null,
        comment: 'thanks',
      },
    ]);
  });

  it('maps string and Date receipt creation times for pending Postgres gift replies', async () => {
    const sql = new MockSql();
    const dateValue = new Date('2026-09-18T11:00:00Z');
    sql.nextRows = [
      {
        event_id: 'r-created-string',
        message_id: 'm1',
        sats: '21',
        payer_account_id: 'payer',
        payer_pubkey: null,
        zap_request_id: null,
        receipt_created_at: '2026-09-18T10:00:00Z',
        comment: '',
      },
      {
        event_id: 'r-created-date',
        message_id: 'm1',
        sats: '1',
        payer_account_id: null,
        payer_pubkey: '84'.repeat(32),
        zap_request_id: 'request-date',
        receipt_created_at: dateValue,
        comment: 'thanks',
      },
    ];
    const listed = await new PostgresMessageStore(sql).listZapReceiptsAwaitingGiftReply(10);
    expect(listed[0]?.receiptCreatedAt).toEqual(new Date('2026-09-18T10:00:00Z'));
    expect(listed[1]?.receiptCreatedAt).toBe(dateValue);
  });

  it('listInvoiceAttemptsForPayer filters payer_account_id without LIMIT', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    await store.listInvoiceAttemptsForPayer('payer');
    expect(sql.queries[0]?.text).toContain('WHERE payer_account_id = $1');
    expect(sql.queries[0]?.text).not.toContain('LIMIT');
    expect(sql.queries[0]?.params).toEqual(['payer']);
  });

  it('listIndexedZapIngests filters outcome indexed without LIMIT', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    await store.listIndexedZapIngests();
    expect(sql.queries[0]?.text).toContain("WHERE outcome = 'indexed'");
    expect(sql.queries[0]?.text).not.toContain('LIMIT');
  });

  it('queries and mutates external attribution state through Postgres', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    sql.queryQueue = [
      [{ event_id: 'receipt-a' }],
      [
        {
          event_id: 'receipt-a',
          message_id: 'm1',
          sats: '21',
          created_at: '2026-09-18T10:00:00Z',
          receipt: '{"id":"receipt-a"}',
        },
      ],
      [{ pubkey: 'aa' }],
      [
        {
          pubkey: '86'.repeat(32),
          receipt_event_id: 'receipt-a',
          created_at: '2026-09-18T10:00:00Z',
        },
      ],
      [],
      [{ pubkey: 'aa' }],
      [{ blocked: 1 }],
      [],
      [{ pubkey: 'aa' }],
      [
        {
          pubkey: '87'.repeat(32),
          blocked_at: '2026-09-18T11:00:00Z',
          blocked_by: 'staff',
          message_id: 'm-external',
        },
      ],
    ];
    expect(
      await store.attributeZapReceipt('receipt-a', {
        payerPubkey: 'AA',
        zapRequestId: 'request-a',
        comment: 'thanks',
      }),
    ).toBe(true);
    expect(sql.queries[0]?.text).toContain('SET payer_pubkey = lower($2)');
    expect(sql.queries[0]?.text).toMatch(
      /NOT EXISTS \([\s\S]*other\.zap_request_id = \$3 AND other\.event_id <> \$1/,
    );
    expect(await store.listUnattributedIndexedReceipts(10)).toEqual([
      {
        receiptEventId: 'receipt-a',
        messageId: 'm1',
        sats: 21,
        createdAt: new Date('2026-09-18T10:00:00Z'),
        receipt: { id: 'receipt-a' },
      },
    ]);
    expect(sql.queries[1]?.params).toEqual([10]);
    expect(sql.queries[1]?.text).not.toContain('(i.created_at, r.event_id) <');
    expect(sql.queries[1]?.text).not.toContain('OFFSET');
    await store.recordZapper('AA', 'receipt-a', new Date('2026-09-18T10:00:00Z'));
    expect(sql.executes[0]?.text).toContain('ON CONFLICT (pubkey) DO NOTHING');
    expect(await store.listZapperPubkeys()).toEqual(['aa']);
    expect((await store.listZappers(1))[0]?.receiptEventId).toBe('receipt-a');
    expect(
      await store.blockPubkeyAndHideRows(
        'AA',
        new Date('2026-09-18T11:00:00Z'),
        'staff',
        'm-external',
      ),
    ).toBe(0);
    expect(sql.queries[4]?.text).toContain('ON CONFLICT (pubkey) DO NOTHING');
    expect(sql.queries[4]?.text).toContain('INSERT INTO nostr_blocked_pubkey');
    expect(await store.listBlockedPubkeys()).toEqual(['aa']);
    expect(await store.isPubkeyBlocked('AA')).toBe(true);
    expect(sql.queries[6]?.text).toContain(
      'SELECT 1 FROM nostr_blocked_pubkey WHERE pubkey = $1 LIMIT 1',
    );
    expect(sql.queries[6]?.params).toEqual(['aa']);
    expect(await store.isPubkeyBlocked('BB')).toBe(false);
    expect(await store.unblockPubkeyByMessage('m-external')).toBe(true);
    expect(sql.queries[8]?.text).toContain(
      'DELETE FROM nostr_blocked_pubkey WHERE message_id = $1 RETURNING pubkey',
    );
    expect((await store.listBlockedPubkeyRows(1))[0]?.blockedBy).toBe('staff');
    expect(sql.executes.some((entry) => entry.text.includes('INSERT INTO nostr_zapper'))).toBe(
      true,
    );
    expect(
      sql.queries.some((entry) => entry.text.includes('INSERT INTO nostr_blocked_pubkey')),
    ).toBe(true);
  });

  it('isZapperPubkey queries nostr_zapper by lower-cased pubkey', async () => {
    const sql = new MockSql();
    sql.nextRows = [{}];
    const store = new PostgresMessageStore(sql);
    expect(await store.isZapperPubkey('AA')).toBe(true);
    expect(sql.queries[0]?.text).toContain('SELECT 1 FROM nostr_zapper WHERE pubkey = $1 LIMIT 1');
    expect(sql.queries[0]?.params).toEqual(['aa']);
    sql.nextRows = [];
    expect(await store.isZapperPubkey('bb')).toBe(false);
  });

  it('blocks and hides external rows in one Postgres statement', async () => {
    const sql = new MockSql();
    const at = new Date('2026-09-18T12:00:00Z');
    sql.queryQueue = [[{ id: 'external-a' }, { id: 'external-b' }], [{ id: 'external-c' }]];
    const store = new PostgresMessageStore(sql);

    await expect(store.blockPubkeyAndHideRows('AA', at, 'staff', 'external-a')).resolves.toBe(2);
    await expect(store.blockPubkeyAndHideRows('aa', at, 'other', 'external-c')).resolves.toBe(1);
    expect(sql.queries).toHaveLength(2);
    for (const query of sql.queries) {
      expect(query.text).toContain('INSERT INTO nostr_blocked_pubkey');
      expect(query.text).toContain('ON CONFLICT (pubkey) DO NOTHING');
      expect(query.text).toContain('UPDATE message');
      expect(query.text).toContain('RETURNING id');
      expect(query.text).toContain('SELECT id FROM hidden');
    }
    expect(sql.queries[0]?.params).toEqual(['AA', at, 'staff', 'external-a']);
    expect(sql.queries[1]?.params).toEqual(['aa', at, 'other', 'external-c']);
    expect(sql.executes).toHaveLength(0);
  });

  it('preserves Postgres Date instances in external attribution rows', async () => {
    const sql = new MockSql();
    const receiptCreatedAt = new Date('2026-09-18T10:00:00Z');
    const zapperCreatedAt = new Date('2026-09-18T11:00:00Z');
    const blockedAt = new Date('2026-09-18T12:00:00Z');
    sql.queryQueue = [
      [
        {
          event_id: 'receipt-date',
          message_id: 'm1',
          sats: '21',
          created_at: receiptCreatedAt,
          receipt: 'invalid-json',
        },
      ],
      [
        {
          pubkey: 'aa',
          receipt_event_id: 'receipt-date',
          created_at: zapperCreatedAt,
        },
      ],
      [
        {
          pubkey: 'aa',
          blocked_at: blockedAt,
          blocked_by: 'staff',
          message_id: 'm-external-date',
        },
      ],
    ];
    const store = new PostgresMessageStore(sql);
    const receipts = await store.listUnattributedIndexedReceipts(1);
    expect(receipts[0]?.createdAt).toBe(receiptCreatedAt);
    expect(receipts[0]?.receipt).toEqual({});
    expect((await store.listZappers(1))[0]?.createdAt).toBe(zapperCreatedAt);
    expect((await store.listBlockedPubkeyRows(1))[0]?.blockedAt).toBe(blockedAt);
  });

  it('uses a strict keyset cursor for tied Postgres receipt listings', async () => {
    const sql = new MockSql();
    const tiedAt = new Date('2026-09-18T10:00:00Z');
    sql.queryQueue = [
      [
        {
          event_id: 'receipt-a',
          message_id: 'm1',
          sats: '21',
          created_at: tiedAt,
          receipt: { id: 'receipt-a' },
        },
      ],
      [{ pubkey: 'bb', receipt_event_id: 'receipt-z', created_at: tiedAt }],
      [
        {
          pubkey: 'dd',
          blocked_at: tiedAt,
          blocked_by: 'staff',
          message_id: 'external-d',
        },
      ],
    ];
    const store = new PostgresMessageStore(sql);

    expect(
      (
        await store.listUnattributedIndexedReceipts(1, {
          createdAt: tiedAt,
          eventId: 'receipt-z',
        })
      )[0]?.receiptEventId,
    ).toBe('receipt-a');
    expect((await store.listZappers(1))[0]?.pubkey).toBe('bb');
    expect((await store.listBlockedPubkeyRows(1))[0]?.pubkey).toBe('dd');
    expect(sql.queries[0]?.text).toContain('ORDER BY i.created_at DESC, r.event_id DESC');
    expect(sql.queries[0]?.text).toContain('(i.created_at, r.event_id) < ($2, $3)');
    expect(sql.queries[0]?.text).toContain('LIMIT $1');
    expect(sql.queries[0]?.text).not.toContain('OFFSET');
    expect(sql.queries[0]?.params).toEqual([1, tiedAt, 'receipt-z']);
    expect(sql.queries[1]?.text).toContain('ORDER BY created_at DESC, pubkey DESC');
    expect(sql.queries[2]?.text).toContain('ORDER BY blocked_at DESC, pubkey DESC');
  });

  it('allows idempotent re-attribution of a Postgres receipt and refreshes payer details', async () => {
    const sql = new MockSql();
    const original = {
      event_id: 'receipt-a',
      message_id: 'm1',
      sats: '21',
      payer_account_id: null,
      payer_pubkey: 'aa',
      zap_request_id: 'request-1',
      gift_reply_id: null,
      comment: 'first',
    };
    const updated = {
      ...original,
      payer_pubkey: 'bb',
      comment: 'updated',
    };
    sql.queryQueue = [[original], [{ event_id: 'receipt-a' }], [updated]];
    const store = new PostgresMessageStore(sql);
    expect((await store.getZapReceiptGift('receipt-a'))?.zapRequestId).toBe('request-1');

    await expect(
      store.attributeZapReceipt('receipt-a', {
        payerPubkey: 'BB',
        zapRequestId: 'request-1',
        comment: 'updated',
      }),
    ).resolves.toBe(true);
    expect(sql.queries[1]?.text).toContain('AND (zap_request_id IS NULL OR zap_request_id = $3)');
    expect(sql.queries[1]?.params).toEqual(['receipt-a', 'BB', 'request-1', 'updated']);
    expect(await store.getZapReceiptGift('receipt-a')).toEqual({
      receiptEventId: 'receipt-a',
      messageId: 'm1',
      sats: 21,
      payerAccountId: null,
      payerPubkey: 'bb',
      zapRequestId: 'request-1',
      giftReplyId: null,
      comment: 'updated',
    });
  });

  it('rejects a different request id for an attributed Postgres receipt without changes', async () => {
    const sql = new MockSql();
    const original = {
      event_id: 'receipt-a',
      message_id: 'm1',
      sats: '21',
      payer_account_id: null,
      payer_pubkey: 'aa',
      zap_request_id: 'request-1',
      gift_reply_id: null,
      comment: 'first',
    };
    sql.queryQueue = [[original], [], [original]];
    const store = new PostgresMessageStore(sql);
    const before = await store.getZapReceiptGift('receipt-a');
    expect(before).toMatchObject({
      payerPubkey: 'aa',
      zapRequestId: 'request-1',
      comment: 'first',
    });

    await expect(
      store.attributeZapReceipt('receipt-a', {
        payerPubkey: 'BB',
        zapRequestId: 'request-2',
        comment: 'replacement',
      }),
    ).resolves.toBe(false);
    expect(sql.queries[1]?.text).toContain('AND (zap_request_id IS NULL OR zap_request_id = $3)');
    expect(sql.queries[1]?.params).toEqual(['receipt-a', 'BB', 'request-2', 'replacement']);
    expect(await store.getZapReceiptGift('receipt-a')).toEqual(before);
  });

  it('returns false without attributing when another receipt holds the request id', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    await expect(
      store.attributeZapReceipt('receipt-b', {
        payerPubkey: 'bb',
        zapRequestId: 'replayed',
        comment: '',
      }),
    ).resolves.toBe(false);
    expect(sql.queries).toHaveLength(1);
    expect(sql.queries[0]?.text).toMatch(
      /NOT EXISTS \([\s\S]*other\.zap_request_id = \$3 AND other\.event_id <> \$1/,
    );
    expect(sql.executes).toEqual([]);
  });

  it('returns false when the attribution update hits a unique violation', async () => {
    const sql = new MockSql();
    sql.queryError = { code: '23505' };
    const store = new PostgresMessageStore(sql);
    await expect(
      store.attributeZapReceipt('receipt-b', {
        payerPubkey: 'bb',
        zapRequestId: 'replayed',
        comment: '',
      }),
    ).resolves.toBe(false);
  });

  it('propagates a non-unique attribution update error', async () => {
    const sql = new MockSql();
    sql.queryError = new Error('attribute boom');
    const store = new PostgresMessageStore(sql);
    await expect(
      store.attributeZapReceipt('receipt-b', {
        payerPubkey: 'bb',
        zapRequestId: 'request-b',
        comment: '',
      }),
    ).rejects.toThrow('attribute boom');
  });

  it('listAuthoredMessages filters account_id without LIMIT', async () => {
    const sql = new MockSql();
    sql.nextRows = [];
    const store = new PostgresMessageStore(sql);
    await store.listAuthoredMessages('acc');
    expect(sql.queries[0]?.text).toContain('WHERE account_id = $1');
    expect(sql.queries[0]?.text).not.toContain('LIMIT');
    expect(sql.queries[0]?.params).toEqual(['acc']);
  });

  it('listFundedCredits filters funded live credits without LIMIT', async () => {
    const sql = new MockSql();
    const funded = new Date('2026-09-26T12:00:00.000Z');
    sql.nextRows = [
      {
        id: 'm-funded',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '21',
        goal_repayable: true,
        goal_term_days: '30',
        goal_funded_at: funded,
      },
    ];
    const store = new PostgresMessageStore(sql);
    const listed = await store.listFundedCredits();
    const text = sql.queries[0]?.text;
    expect(text).toContain('parent_id IS NULL');
    expect(text).toContain('deleted_at IS NULL');
    expect(text).toContain('goal_repayable IS TRUE');
    expect(text).toContain('goal_term_days IS NOT NULL');
    expect(text).toContain('goal_funded_at IS NOT NULL');
    expect(text).toContain('account_id IS NOT NULL');
    expect(text).not.toContain('LIMIT');
    expect(sql.queries[0]?.params).toEqual([]);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.accountId).toBe('acc');
    expect(listed[0]?.goalRepayable).toBe(true);
    expect(listed[0]?.goalTermDays).toBe(30);
    expect(listed[0]?.goalFundedAt).toEqual(funded);
  });

  it('heartStats returns an empty map without querying for an empty id list', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.heartStats([], null)).toEqual(new Map());
    expect(sql.queries).toEqual([]);
  });

  it('heartStats returns an empty map without querying when no id is a uuid', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.heartStats(['not-a-uuid'], null)).toEqual(new Map());
    expect(sql.queries).toEqual([]);
  });

  it('heartStats maps heart_count and hearted from query rows', async () => {
    const sql = new MockSql();
    const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const third = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const fourth = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    sql.nextRows = [
      { message_id: first, heart_count: '2', hearted: 't' },
      { message_id: second, heart_count: 1, hearted: true },
      { message_id: third, heart_count: 1, hearted: false },
      { message_id: fourth, heart_count: 1, hearted: null },
    ];
    const store = new PostgresMessageStore(sql);
    const stats = await store.heartStats([first, second, third, fourth], 'acc');
    expect(stats).toEqual(
      new Map([
        [first, { heartCount: 2, hearted: true }],
        [second, { heartCount: 1, hearted: true }],
        [third, { heartCount: 1, hearted: false }],
        [fourth, { heartCount: 1, hearted: false }],
      ]),
    );
    expect(sql.queries).toHaveLength(1);
    expect(sql.queries[0]?.text).toMatch(/message_invoice/);
    expect(sql.queries[0]?.text).toMatch(/nostr_zap_payment/);
    expect(sql.queries[0]?.params[0]).not.toBeUndefined();
    expect(sql.queries[0]?.params[1]).toBe('acc');
  });

  it('heartSenders joins claimed hearts to accounts and returns an empty list for a non-UUID', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    expect(await store.heartSenders('not-a-uuid')).toEqual([]);
    expect(sql.queries).toEqual([]);
    const messageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    sql.nextRows = [
      {
        account_id: 'payer',
        name: 'Ada',
        username: 'ada',
        role: 'verified',
        amount_sats: '21',
        fiat_usd: '0.02',
        fiat_chf: '0.02',
        fiat_eur: '0.02',
        fiat_php: '1.25',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
      },
      {
        account_id: 'gone',
        name: null,
        username: null,
        role: null,
        amount_sats: 1,
        fiat_usd: null,
        fiat_chf: null,
        fiat_eur: null,
        fiat_php: null,
        created_at: new Date('2026-08-28T11:00:00.000Z'),
      },
      {
        account_id: 'string-date',
        name: 'Cy',
        username: null,
        role: 'basis',
        amount_sats: 5,
        fiat_usd: '0.01',
        fiat_chf: '0.01',
        fiat_eur: '0.01',
        fiat_php: '0.56',
        created_at: '2026-08-28T10:00:00.000Z',
      },
    ];
    expect(await store.heartSenders(messageId)).toEqual([
      {
        accountId: 'payer',
        name: 'Ada',
        username: 'ada',
        role: 'verified',
        sats: 21,
        amountUsd: '0.02',
        amountChf: '0.02',
        amountEur: '0.02',
        amountPhp: '1.25',
        createdAt: new Date('2026-08-28T12:00:00.000Z'),
      },
      {
        accountId: 'gone',
        name: null,
        sats: 1,
        amountUsd: null,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        createdAt: new Date('2026-08-28T11:00:00.000Z'),
      },
      {
        accountId: 'string-date',
        name: 'Cy',
        role: 'basis',
        sats: 5,
        amountUsd: '0.01',
        amountChf: '0.01',
        amountEur: '0.01',
        amountPhp: '0.56',
        createdAt: new Date('2026-08-28T10:00:00.000Z'),
      },
    ]);
    expect(sql.queries[0]?.text).toContain('LEFT JOIN account a');
    // Only a pinned amount is public; an unpinned (refused) row reads null.
    expect(sql.queries[0]?.text).toContain(
      'CASE WHEN i.fiat_pinned THEN i.fiat_usd::text END AS fiat_usd',
    );
    expect(sql.queries[0]?.text).toContain(
      'CASE WHEN i.fiat_pinned THEN i.fiat_chf::text END AS fiat_chf',
    );
    expect(sql.queries[0]?.text).toContain(
      'CASE WHEN i.fiat_pinned THEN i.fiat_eur::text END AS fiat_eur',
    );
    expect(sql.queries[0]?.text).toContain(
      'CASE WHEN i.fiat_pinned THEN i.fiat_php::text END AS fiat_php',
    );
    expect(sql.queries[0]?.text).toContain('ORDER BY i.created_at DESC, i.id DESC');
    expect(sql.queries[0]?.params).toEqual([messageId]);
  });

  describe('shop pair when transaction is set', () => {
    const COMPLETE = {
      lat: 47.3,
      lng: 8.5,
      label: 'Stall',
      address: {
        street: 'Bahnhofstrasse',
        houseNumber: '1',
        postalCode: '8001',
        city: 'Zürich',
        country: 'CH',
      },
    };
    const LONG = 'Fresh coffee roasted here every morning.';
    const OTHER_LONG = 'Beans arrive before dawn and the first cups go out at seven.';

    function sqlWithTransaction(): MockSql {
      const sql = new MockSql();
      sql.transaction = async <T>(run: (tx: SqlClient) => Promise<T>): Promise<T> => run(sql);
      return sql;
    }

    function locked(text: string): {
      text: string;
      place_lat: number;
      place_lng: number;
      place_label: string;
      place_street: string;
      place_house_number: string;
      place_postal_code: string;
      place_city: string;
      place_country: string;
    } {
      return {
        text,
        place_lat: COMPLETE.lat,
        place_lng: COMPLETE.lng,
        place_label: COMPLETE.label,
        place_street: COMPLETE.address.street,
        place_house_number: COMPLETE.address.houseNumber,
        place_postal_code: COMPLETE.address.postalCode,
        place_city: COMPLETE.address.city,
        place_country: COMPLETE.address.country,
      };
    }

    it('returns false or undefined when the lock is empty and does not update', async () => {
      const placeSql = sqlWithTransaction();
      placeSql.queryQueue = [[]];
      expect(await new PostgresMessageStore(placeSql).setPlace('m1', COMPLETE)).toBe(false);
      expect(placeSql.queries).toHaveLength(1);
      expect(placeSql.queries[0]?.text ?? '').not.toMatch(/UPDATE message/);

      const textSql = sqlWithTransaction();
      textSql.queryQueue = [[]];
      expect(await new PostgresMessageStore(textSql).updateText('m1', 'hi')).toBeUndefined();
      expect(textSql.queries).toHaveLength(1);
      expect(textSql.queries[0]?.text ?? '').not.toMatch(/UPDATE message/);
    });

    it('returns shopTextProblem when setPlace completes a pin on the locked text hi', async () => {
      const sql = sqlWithTransaction();
      sql.queryQueue = [[locked('hi')]];
      const next = {
        lat: 46.2,
        lng: 7.2,
        label: 'Kiosk',
        address: {
          street: 'Seestrasse',
          houseNumber: '9',
          postalCode: '6003',
          city: 'Luzern',
          country: 'CH',
        },
      };
      expect(await new PostgresMessageStore(sql).setPlace('m1', next)).toBe(
        shopTextProblem('hi', next),
      );
      expect(sql.queries.some((query) => /UPDATE message/.test(query.text))).toBe(false);
    });

    it('returns shopTextProblem when updateText stores hi under a complete pin', async () => {
      const sql = sqlWithTransaction();
      sql.queryQueue = [[locked(LONG)]];
      expect(await new PostgresMessageStore(sql).updateText('m1', 'hi')).toBe(
        shopTextProblem('hi', COMPLETE),
      );
      expect(sql.queries.some((query) => /UPDATE message/.test(query.text))).toBe(false);
    });

    it('reads the edited text back on the same mock after the history update', async () => {
      const sql = sqlWithTransaction();
      const readBack = 'Served from the read-back row every morning.';
      sql.queryQueue = [
        [locked(LONG)],
        [{ id: 'm1' }],
        [
          {
            id: 'm1',
            account_id: 'acc',
            name: 'Ada',
            text: readBack,
            created_at: new Date(0),
            has_photo: false,
            event_id: 'ee'.repeat(32),
            nostr_publish_state: 'published',
            sats: 21,
          },
        ],
      ];
      const written = await new PostgresMessageStore(sql).updateText('m1', OTHER_LONG, {
        id: 'e1',
        messageId: 'm1',
        actorId: 'staff',
        createdAt: new Date(0),
        field: 'text',
        before: LONG,
        after: OTHER_LONG,
      });
      if (typeof written !== 'object' || written === null) {
        throw new Error('expected a message row');
      }
      expect(written.text).toBe(readBack);
      expect(sql.queries).toHaveLength(3);
      expect(sql.queries[0]?.text).toMatch(/FOR UPDATE/);
      expect(sql.queries[0]?.text).not.toMatch(/UPDATE message/);
      expect(sql.queries[1]?.text).toMatch(/UPDATE message SET text/);
      expect(sql.queries[1]?.text).toMatch(/INSERT INTO message_edit/);
      expect(sql.queries[2]?.text).toMatch(/FROM message WHERE id = \$1/);
    });

    it('writes the pin on the same mock when the locked text already fits', async () => {
      const sql = sqlWithTransaction();
      sql.queryQueue = [[locked(LONG)], [{ id: 'm1' }]];
      expect(await new PostgresMessageStore(sql).setPlace('m1', COMPLETE)).toBe(true);
      expect(sql.queries).toHaveLength(2);
      expect(sql.queries[0]?.text).toMatch(/FOR UPDATE/);
      expect(sql.queries[0]?.text).not.toMatch(/UPDATE message/);
      expect(sql.queries[1]?.text).toMatch(/UPDATE message SET place_lat/);
      expect(sql.queries[1]?.text).toMatch(/deleted_at IS NULL/);
    });

    it('returns undefined when the history update locks a row but the read-back is empty', async () => {
      const sql = sqlWithTransaction();
      sql.queryQueue = [[locked(LONG)], [{ id: 'm1' }], []];
      expect(
        await new PostgresMessageStore(sql).updateText('m1', OTHER_LONG, {
          id: 'e1',
          messageId: 'm1',
          actorId: 'staff',
          createdAt: new Date(0),
          field: 'text',
          before: LONG,
          after: OTHER_LONG,
        }),
      ).toBeUndefined();
      expect(sql.queries).toHaveLength(3);
      expect(sql.queries[2]?.text).toMatch(/FROM message WHERE id = \$1/);
    });
  });
});

describe('migrateMessageSchema fiat backfill', () => {
  it('executes no statement containing SET fiat_usd', async () => {
    const sql = new MockSql();
    sql.queryQueue = [
      [{ id: 'm-priced', created_at: new Date('2026-06-01T12:00:00.000Z'), amount_sats: 1000 }],
      [
        { day: '2026-06-01', usd_per_btc: '100000', quote: null, rate: null },
        { day: '2026-06-01', usd_per_btc: '100000', quote: 'CHF', rate: '0.80' },
        { day: '2026-06-01', usd_per_btc: '100000', quote: 'EUR', rate: '0.90' },
        { day: '2026-06-01', usd_per_btc: '100000', quote: 'PHP', rate: '50' },
      ],
    ];
    await migrateMessageSchema(sql);
    expect(sql.executes.filter((row) => row.text.includes('SET fiat_usd'))).toEqual([]);
  });
});

describe('message payment fiat snapshot', () => {
  function spotFetch(amount: string): (input: string | URL | Request) => Promise<Response> {
    return async () =>
      new Response(JSON.stringify({ data: { amount } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
  }

  it('the omitted snapshot stays null when a paid note omits fiat', async () => {
    let spotCalls = 0;
    let rateCalls = 0;
    const store = new InMemoryMessageStore([], {
      fetchImpl: async () => {
        spotCalls += 1;
        return spotFetch('100000')('https://example.invalid');
      },
      fiatRates: {
        ensureDays: async () => {
          rateCalls += 1;
          return new Map([['2026-06-01', { CHF: '0.80', EUR: '0.90', PHP: '50' }]]);
        },
      },
      now: () => Date.parse('2026-06-01T00:00:00.000Z'),
    });
    const created = await store.create({
      ...EARLY,
      id: 'm-spot',
      sats: 1000,
      createdAt: new Date('2026-06-01T12:00:00.000Z'),
    });
    expect(created.amountUsd).toBeNull();
    expect(created.amountChf).toBeNull();
    expect(created.amountEur).toBeNull();
    expect(created.amountPhp).toBeNull();
    expect(spotCalls).toBe(0);
    expect(rateCalls).toBe(0);
  });

  it('stores four nulls when create is given a snapshot of four nulls', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.create(
      { ...EARLY, id: 'm-snap-nulls' },
      undefined,
      undefined,
      undefined,
      { usd: null, chf: null, eur: null, php: null },
    );
    expect(created.amountUsd).toBeNull();
    expect(created.amountChf).toBeNull();
    expect(created.amountEur).toBeNull();
    expect(created.amountPhp).toBeNull();
    const row = await store.getById('m-snap-nulls');
    expect(row?.amountUsd).toBeNull();
    expect(row?.amountChf).toBeNull();
    expect(row?.amountEur).toBeNull();
    expect(row?.amountPhp).toBeNull();
  });

  it('stores four nulls when the snapshot argument is omitted', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.create({ ...EARLY, id: 'm-snap-omit' });
    expect(created.amountUsd).toBeNull();
    expect(created.amountChf).toBeNull();
    expect(created.amountEur).toBeNull();
    expect(created.amountPhp).toBeNull();
    const row = await store.getById('m-snap-omit');
    expect(row?.amountUsd).toBeNull();
    expect(row?.amountChf).toBeNull();
    expect(row?.amountEur).toBeNull();
    expect(row?.amountPhp).toBeNull();
  });

  it('stores the snapshot strings unchanged, including trailing zeros', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.create(
      { ...EARLY, id: 'm-snap-text' },
      undefined,
      undefined,
      undefined,
      { usd: '1.00', chf: '0.90', eur: '0.85', php: '12.00' },
    );
    expect(created.amountUsd).toBe('1.00');
    expect(created.amountChf).toBe('0.90');
    expect(created.amountEur).toBe('0.85');
    expect(created.amountPhp).toBe('12.00');
    const row = await store.getById('m-snap-text');
    expect(row?.amountUsd).toBe('1.00');
    expect(row?.amountChf).toBe('0.90');
    expect(row?.amountEur).toBe('0.85');
    expect(row?.amountPhp).toBe('12.00');
  });

  it('the omitted snapshot stays null when the cross book throws', async () => {
    let spotCalls = 0;
    let rateCalls = 0;
    const store = new InMemoryMessageStore([], {
      fetchImpl: async () => {
        spotCalls += 1;
        return spotFetch('100000')('https://example.invalid');
      },
      fiatRates: {
        ensureDays: async () => {
          rateCalls += 1;
          throw new Error('frankfurter down');
        },
      },
    });
    const created = await store.create({
      ...EARLY,
      id: 'm-cross-down',
      sats: 1000,
      createdAt: new Date('2026-06-01T12:00:00.000Z'),
    });
    expect(created.amountUsd).toBeNull();
    expect(created.amountChf).toBeNull();
    expect(created.amountEur).toBeNull();
    expect(created.amountPhp).toBeNull();
    expect(spotCalls).toBe(0);
    expect(rateCalls).toBe(0);
  });

  it('adds a later snapshot onto stored fiat and rejects a bad amount', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'm-add',
        sats: 1000,
        amountUsd: '0.01',
        amountChf: null,
        amountEur: '0.90',
        amountPhp: '1.00',
      },
      {
        ...EARLY,
        id: 'm-cross',
        sats: 1000,
        amountUsd: '1.00',
        amountChf: '0.80',
        amountEur: null,
        amountPhp: null,
      },
    ]);
    await store.addSats('m-add', 1000, {
      usd: '0.01',
      chf: '0.40',
      eur: null,
      php: '0.01',
    });
    const row = await store.getById('m-add');
    expect(row?.amountUsd).toBe('0.02');
    expect(row?.amountChf).toBe('0.40');
    expect(row?.amountEur).toBe('0.90');
    expect(row?.amountPhp).toBe('1.01');
    await store.addSats('m-cross', 1000, {
      usd: '1.00',
      chf: '0.80',
      eur: '0.90',
      php: null,
    });
    const crossed = await store.getById('m-cross');
    expect(crossed?.amountChf).toBe('1.60');
    expect(crossed?.amountEur).toBe('0.90');
    expect(crossed?.amountPhp).toBeNull();
    expect(() => {
      void store.addSats('m-add', 1, { usd: 'nope', chf: null, eur: null, php: null });
    }).toThrow('stored fiat amount must have two decimals');
  });

  it('keeps a stored sibling when a later credit has no dollar amount', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'm-sibling',
        sats: 21,
        amountUsd: null,
        amountChf: '4.00',
        amountEur: null,
        amountPhp: '1.00',
      },
    ]);
    await store.addSats('m-sibling', 21, {
      usd: null,
      chf: '4.00',
      eur: '1.00',
      php: null,
    });
    const row = await store.getById('m-sibling');
    expect(row?.sats).toBe(42);
    expect(row?.amountUsd).toBeNull();
    expect(row?.amountChf).toBe('8.00');
    expect(row?.amountEur).toBe('1.00');
    expect(row?.amountPhp).toBe('1.00');
  });

  it('leaves each fiat column alone when extra sats are 0 or that delta is null', async () => {
    const store = new InMemoryMessageStore([
      {
        ...EARLY,
        id: 'm-keep',
        sats: 21,
        amountUsd: '1.00',
        amountChf: null,
        amountEur: '0.90',
        amountPhp: '1.00',
      },
    ]);
    await store.addSats('m-keep', 0, { usd: '9.00', chf: '9.00', eur: '9.00', php: '9.00' });
    const held = await store.getById('m-keep');
    expect(held?.sats).toBe(21);
    expect(held?.amountUsd).toBe('1.00');
    expect(held?.amountChf).toBeNull();
    expect(held?.amountEur).toBe('0.90');
    expect(held?.amountPhp).toBe('1.00');
    await store.addSats('m-keep', 5, { usd: null, chf: '0.40', eur: null, php: null });
    const row = await store.getById('m-keep');
    expect(row?.sats).toBe(26);
    expect(row?.amountUsd).toBe('1.00');
    expect(row?.amountChf).toBe('0.40');
    expect(row?.amountEur).toBe('0.90');
    expect(row?.amountPhp).toBe('1.00');
  });
});

describe('message fiat accumulator SQL', () => {
  it('keeps a null delta and assigns onto a null column', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    await store.addSats('m1', 7, { usd: '1.00', chf: null, eur: '0.90', php: null });
    const added = sql.executes.at(-1)?.text ?? '';
    expect(added).toContain('WHEN $2::bigint = 0 THEN fiat_usd');
    expect(added).toContain('WHEN $3::numeric IS NULL THEN fiat_usd');
    expect(added).toContain('WHEN fiat_usd IS NULL THEN $3::numeric');
    expect(added).toContain('WHEN fiat_chf IS NULL THEN $4::numeric');
    expect(added).not.toContain('THEN NULL');
    expect(added).not.toContain('sats = 0 AND fiat_usd IS NULL');
    await store.recordZapReceipt('evt', 'm1', 7, { usd: null, chf: '1.00', eur: null, php: null });
    const zap = sql.queries.at(-1)?.text ?? '';
    expect(zap).toContain('WHEN inserted.sats = 0 THEN message.fiat_usd');
    expect(zap).toContain('WHEN $4::numeric IS NULL THEN message.fiat_usd');
    expect(zap).toContain('WHEN message.fiat_usd IS NULL THEN $4::numeric');
    expect(zap).toContain('WHEN message.fiat_chf IS NULL THEN $5::numeric');
    expect(zap).not.toContain('THEN NULL');
  });

  it('stores a currency ask and nulls it on a reply', async () => {
    const sql = new MockSql();
    const store = new PostgresMessageStore(sql);
    const row: MessageRow = {
      id: 'm-cur',
      accountId: 'acc',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 2000,
      goalCurrency: 'USD',
      goalAmount: '1.5',
      goalAmountUsd: '1.50',
      goalAmountChf: null,
      goalAmountEur: '1.40',
      goalAmountPhp: null,
    };
    await store.create(row);
    expect(sql.executes[0]?.params.slice(30, 44)).toEqual([
      'USD',
      '1.5',
      '1.50',
      null,
      '1.40',
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    sql.nextRows = [{ id: 'child-cur' }];
    await store.create({
      ...row,
      id: 'child-cur',
      parentId: 'm-cur',
      text: 'reply',
      goalRepayable: true,
    });
    expect(sql.queries[0]?.params[15]).toBeNull();
    expect(sql.queries[0]?.params.slice(30, 44)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      null,
      null,
    ]);
    sql.nextRows = [
      {
        id: 'm-cur',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '2000',
        goal_currency: 'USD',
        goal_amount: '1.50000000',
        goal_fiat_usd: '1.50',
        goal_fiat_chf: null,
        goal_fiat_eur: '1.4',
        goal_fiat_php: null,
      },
    ];
    const mapped = await store.getById('m-cur');
    expect(mapped?.goalCurrency).toBe('USD');
    expect(mapped?.goalAmount).toBe('1.5');
    expect(mapped?.goalAmountUsd).toBe('1.50');
    sql.nextRows = [
      {
        id: 'm-cur',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '10000',
        goal_currency: 'USD',
        goal_amount: '5.00000000',
        goal_amount_text: '5.00',
        goal_fiat_usd: '5.00',
        goal_fiat_chf: '4.50',
        goal_fiat_eur: null,
        goal_fiat_php: null,
      },
    ];
    const kept = await store.getById('m-cur');
    expect(kept?.goalAmount).toBe('5.00');
    expect(kept?.goalAmountUsd).toBe('5.00');
    expect(mapped?.goalAmountEur).toBe('1.40');
    expect(mapped?.goalAmountChf).toBeNull();
    sql.nextRows = [
      {
        id: 'm-cur',
        account_id: 'acc',
        name: 'Ada',
        text: 'ask',
        created_at: new Date('2026-08-28T12:00:00.000Z'),
        has_photo: false,
        goal_sats: '2000',
        goal_currency: 'USD',
        goal_amount: '1.5',
        goal_fiat_usd: 'nope',
        goal_fiat_chf: '',
        goal_fiat_eur: null,
        goal_fiat_php: null,
      },
    ];
    const unusable = await store.getById('m-cur');
    expect(unusable?.goalAmountUsd).toBeNull();
    expect(unusable?.goalAmountChf).toBeNull();
  });

  it('keeps a currency ask in memory and clears it on a reply', async () => {
    const store = new InMemoryMessageStore();
    const created = await store.create({
      ...EARLY,
      id: 'ask',
      goalSats: 2000,
      goalCurrency: 'USD',
      goalAmount: '1.5',
      goalAmountUsd: '1.50',
      goalAmountChf: null,
      goalAmountEur: null,
      goalAmountPhp: null,
    });
    expect(created.goalCurrency).toBe('USD');
    expect(created.goalAmount).toBe('1.5');
    const child = await store.create({
      ...EARLY,
      id: 'child',
      parentId: 'ask',
      text: 'reply',
      goalSats: 2000,
      goalCurrency: 'USD',
      goalAmount: '1.5',
      goalRepayable: true,
    });
    expect(child.goalSats).toBeNull();
    expect(child.goalCurrency).toBeNull();
    expect(child.goalAmount).toBeNull();
    expect(child.goalAmountUsd).toBeNull();
    expect(child.goalRepayable).toBeNull();
  });
});

describe('shop identity on message rows', () => {
  const SHOP_PUBKEY = 'ab'.repeat(32);
  const SHOP_PLACE = {
    lat: 47.3,
    lng: 8.5,
    label: 'Coffee Lab',
    address: {
      street: 'Main Street',
      houseNumber: '1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    },
  };
  const SHOP_ROW: MessageRow = {
    ...EARLY,
    id: 'shop-1',
    text: 'Fresh coffee roasted here every morning. #21GiftsShop',
    place: SHOP_PLACE,
    shopAccount: { id: 'till', username: 'coffee', name: 'Coffee' },
  };

  it('in memory: lists shopNpub only for a listed shop with a key and keeps such a note', async () => {
    const store = new InMemoryMessageStore([SHOP_ROW, { ...SHOP_ROW, id: 'shop-2' }]);
    store.setShopNpub('missing', 'npub1x');
    store.setShopNpub('shop-1', nip19.npubEncode(SHOP_PUBKEY));
    const byId = new Map((await store.listPlaces(10)).map((row) => [row.id, row.shopNpub]));
    expect(byId.get('shop-1')).toBe(nip19.npubEncode(SHOP_PUBKEY));
    expect(byId.get('shop-2')).toBeNull();
    await store.updateText('shop-1', 'Fresh coffee roasted here every morning.');
    expect((await store.listPlaces(10)).find((row) => row.id === 'shop-1')?.shopNpub).toBeNull();
    expect(await store.deleteById('shop-1')).toBe(false);
    expect(await store.getById('shop-1')).toBeDefined();
    store.setShopNpub('shop-2', null);
    expect(await store.deleteById('shop-2')).toBe(true);
  });

  it('postgres: maps the shop pubkey of a row to its npub', async () => {
    const sql = new MockSql();
    sql.nextRows = [
      {
        id: 'shop-1',
        account_id: 'acc',
        name: 'Ada',
        text: 'shop',
        created_at: new Date(0),
        has_photo: false,
        shop_nostr_pubkey: SHOP_PUBKEY,
      },
    ];
    const row = await new PostgresMessageStore(sql).getById('shop-1');
    expect(row?.shopNpub).toBe(nip19.npubEncode(SHOP_PUBKEY));
    expect(sql.queries[0]?.text).toMatch(
      /\(SELECT nostr_pubkey FROM shop_identity WHERE shop_identity\.message_id = message\.id\) AS shop_nostr_pubkey/,
    );
  });

  it('postgres: lists shopNpub only for a listed shop with a key', async () => {
    const base = {
      name: 'Ada',
      created_at: new Date(0),
      place_lat: 47.3,
      place_lng: 8.5,
      place_label: 'Coffee Lab',
      place_street: 'Main Street',
      place_house_number: '1',
      place_postal_code: '8001',
      place_city: 'Zürich',
      place_country: 'CH',
      account_id: 'acc',
      text: SHOP_ROW.text,
      shop: true,
    };
    const sql = new MockSql();
    sql.nextRows = [
      { ...base, id: 'a', shop_account_id: 'till', shop_nostr_pubkey: SHOP_PUBKEY },
      { ...base, id: 'b', shop_account_id: null, shop_nostr_pubkey: SHOP_PUBKEY },
      { ...base, id: 'c', shop_account_id: 'till', shop_nostr_pubkey: null },
    ];
    const rows = await new PostgresMessageStore(sql).listPlaces(10);
    expect(rows.map((row) => row.shopNpub)).toEqual([nip19.npubEncode(SHOP_PUBKEY), null, null]);
  });

  it('postgres: a transactional delete keeps a credit with sats', async () => {
    const sql = new MockSql();
    sql.transaction = async <T>(run: (tx: SqlClient) => Promise<T>): Promise<T> => run(sql);
    sql.queryQueue = [
      [{ goal_repayable: true, sats: '5' }],
      [{ goal_repayable: true, sats: 0 }],
      [],
      [{ id: 'm1', video_content_type: null }],
      [],
    ];
    const store = new PostgresMessageStore(sql);
    expect(await store.deleteById('m1')).toBe(false);
    expect(sql.queries).toHaveLength(1);
    expect(await store.deleteById('m1')).toBe(true);
    expect(await store.deleteById('gone')).toBe(false);
  });

  it('freezes each fiat currency and previews the oldest indexed ingest values', async () => {
    for (const currency of ['USD', 'CHF', 'EUR', 'PHP'] as const) {
      const store = new InMemoryMessageStore();
      const id = `credit-${currency}`;
      await store.create({
        ...EARLY,
        id,
        goalSats: 100,
        goalCurrency: currency,
        // Above every gift-time amount below (at most 4.00), so the fiat credit is
        // still collecting when it closes and the close freezes the payer cents.
        goalAmount: '5.00',
        goalRepayable: true,
        goalTermDays: 1,
      });
      await store.recordZapReceipt('receipt', id, 10, {
        usd: '1.00',
        chf: '2.00',
        eur: '3.00',
        php: '4.00',
      });
      await store.updateZapReceiptGift('receipt', { payerAccountId: 'giver' });
      await store.closeCredit(id, new Date('2099-11-11T12:00:00.000Z'));
      expect((await store.getById(id))?.goalDebtFrozen).toBe(true);
      const [payer] = await store.listCreditPayers(id);
      expect(payer?.[currency.toLowerCase() as 'usd' | 'chf' | 'eur' | 'php']).toBe(
        currency === 'USD'
          ? '1.00'
          : currency === 'CHF'
            ? '2.00'
            : currency === 'EUR'
              ? '3.00'
              : '4.00',
      );
    }

    const preview = new InMemoryMessageStore();
    await preview.recordZapReceipt('preview-receipt', 'preview', 10, {
      usd: '0.10',
      chf: '0.20',
      eur: '0.30',
      php: '0.40',
    });
    await preview.updateZapReceiptGift('preview-receipt', { payerAccountId: 'giver' });
    for (const [id, createdAt, amount] of [
      ['ingest-z', new Date(1), '3.00'],
      ['ingest-a', new Date(1), '1.00'],
      ['ingest-new', new Date(2), '2.00'],
    ] as const) {
      await preview.recordZapIngest({
        id,
        createdAt,
        receiptId: 'preview-receipt',
        noteEventId: null,
        messageId: 'preview',
        outcome: 'indexed',
        reason: null,
        amountSats: 10,
        amountUsd: amount,
        amountChf: amount,
        amountEur: amount,
        amountPhp: amount,
        receiptPubkey: null,
        receipt: {},
      });
    }
    for (const currency of ['USD', 'CHF', 'EUR', 'PHP'] as const) {
      expect(await preview.previewCreditPayerSnapshot('preview', currency)).toEqual([
        { accountId: 'giver', sats: 10, units: 100n },
      ]);
    }

    await preview.recordZapReceipt('anonymous-preview', 'preview', 5, {
      usd: '9.99',
      chf: null,
      eur: null,
      php: null,
    });
    for (const [id, createdAt, amount] of [
      ['anonymous-new', new Date(4), '0.90'],
      ['anonymous-old', new Date(3), '0.50'],
    ] as const) {
      await preview.recordZapIngest({
        id,
        createdAt,
        receiptId: 'anonymous-preview',
        noteEventId: null,
        messageId: 'preview',
        outcome: 'indexed',
        reason: null,
        amountSats: 5,
        amountUsd: amount,
        amountChf: null,
        amountEur: null,
        amountPhp: null,
        receiptPubkey: null,
        receipt: {},
      });
    }
    expect(await preview.previewCreditPayerSnapshot('preview', 'USD', undefined, true)).toEqual([
      { accountId: 'giver', sats: 10, units: 100n },
      { accountId: '', sats: 5, units: 50n },
    ]);
  });

  it('covers in-memory repayment conflict, duplicate, missing-note, and close guards', async () => {
    const store = new InMemoryMessageStore();
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    await store.markRepaymentPaid({
      messageId: 'legacy',
      dayIndex: 0,
      recipientAccountId: 'giver',
      dueSats: 10,
      paidAt,
    });
    expect(
      await store.markRepaymentPartPaid({
        messageId: 'legacy',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 0,
        units: 1n,
        sats: 1,
        shareUnits: 10n,
        paidAt,
      }),
    ).toBeUndefined();

    const part = {
      messageId: 'missing-note',
      dayIndex: 0,
      recipientAccountId: 'giver',
      partIndex: 0,
      units: 2n,
      sats: 2,
      shareUnits: 10n,
      paidAt,
    };
    const first = await store.markRepaymentPartPaid(part);
    const duplicate = await store.markRepaymentPartPaid({ ...part, paidAt: new Date(0) });
    expect(duplicate).toEqual(first);
    expect(duplicate?.paidAt).not.toBe(first?.paidAt);
    expect(await store.listLoanLedger('giver')).toEqual([]);

    await store.create({ ...EARLY, id: 'part-note', accountId: 'author' });
    await store.markRepaymentPartPaid({ ...part, messageId: 'part-note', partIndex: 1 });
    expect(await store.listLoanLedger('stranger')).toEqual([]);

    expect(await store.closeCredit('missing', paidAt)).toBeUndefined();
    await store.create({ ...EARLY, id: 'gift' });
    expect(await store.closeCredit('gift', paidAt)).toBeUndefined();
    await store.create({ ...EARLY, id: 'credit-no-term', goalRepayable: true });
    expect(await store.closeCredit('credit-no-term', paidAt)).toBeUndefined();
  });

  it('sorts tied in-memory message invoice attempts by id', async () => {
    const store = new InMemoryMessageStore();
    const createdAt = new Date('2026-11-11T12:00:00.000Z');
    const attempt = (id: string, at = createdAt): MessageInvoiceAttempt => ({
      id,
      createdAt: at,
      messageId: 'm1',
      payerAccountId: 'payer',
      authorAccountId: 'author',
      amountSats: 1,
      lightningAddress: null,
      zapRequest: null,
      result: 'ok',
      httpStatus: 200,
      pr: 'lnbc',
      paymentHash: null,
      description: null,
      descriptionHash: null,
      isNip57Invoice: false,
      lnurlResponse: null,
    });
    await store.recordInvoiceAttempt(attempt('a'));
    await store.recordInvoiceAttempt(attempt('z'));
    await store.recordInvoiceAttempt(attempt('old', new Date(createdAt.getTime() - 1)));
    expect((await store.listInvoiceAttemptsForMessage('m1')).map((row) => row.id)).toEqual([
      'z',
      'a',
      'old',
    ]);
  });

  it('maps Postgres frozen payer variants and an unbounded snapshot preview', async () => {
    const sql = new MockSql();
    sql.queryQueue = [
      [
        {
          account_id: 'usd',
          sats: '1',
          usd: 'spot-usd',
          chf: 'spot-chf',
          eur: 'spot-eur',
          php: 'spot-php',
          debt_frozen: true,
          goal_currency: 'USD',
          snapshot_currency: null,
          snapshot_units: null,
        },
        {
          account_id: 'chf',
          sats: 2,
          usd: null,
          chf: 'spot-chf',
          eur: null,
          php: null,
          debt_frozen: 'f',
          goal_currency: 'CHF',
          snapshot_currency: 'CHF',
          snapshot_units: '123',
        },
        {
          account_id: 'eur',
          sats: 3,
          usd: null,
          chf: null,
          eur: 'spot-eur',
          php: null,
          debt_frozen: false,
          goal_currency: 'EUR',
          snapshot_currency: 'EUR',
          snapshot_units: 234,
        },
        {
          account_id: 'php',
          sats: 4,
          usd: null,
          chf: null,
          eur: null,
          php: 'spot-php',
          debt_frozen: false,
          goal_currency: 'PHP',
          snapshot_currency: 'PHP',
          snapshot_units: 345,
        },
        {
          account_id: 'spot',
          sats: 5,
          usd: 'spot-usd',
          chf: 'spot-chf',
          eur: 'spot-eur',
          php: 'spot-php',
          debt_frozen: false,
          goal_currency: 'USD',
          snapshot_currency: null,
          snapshot_units: null,
        },
      ],
      [
        {
          account_id: 'giver',
          sats: '5',
          usd: null,
          chf: null,
          eur: null,
          php: '0.06',
        },
      ],
    ];
    const store = new PostgresMessageStore(sql);
    expect(await store.listCreditPayers('credit')).toEqual([
      {
        accountId: 'usd',
        sats: 1,
        usd: '0.00',
        chf: 'spot-chf',
        eur: 'spot-eur',
        php: 'spot-php',
      },
      { accountId: 'chf', sats: 2, usd: null, chf: '1.23', eur: null, php: null },
      { accountId: 'eur', sats: 3, usd: null, chf: null, eur: '2.34', php: null },
      { accountId: 'php', sats: 4, usd: null, chf: null, eur: null, php: '3.45' },
      {
        accountId: 'spot',
        sats: 5,
        usd: 'spot-usd',
        chf: 'spot-chf',
        eur: 'spot-eur',
        php: 'spot-php',
      },
    ]);
    expect(await store.previewCreditPayerSnapshot('credit', 'PHP')).toEqual([
      { accountId: 'giver', sats: 5, units: 6n },
    ]);
    expect(sql.queries[1]?.params).toEqual(['credit', false, false, null, false]);
  });

  it('lists and writes Postgres repayment parts, including idempotent fallbacks', async () => {
    const sql = new MockSql();
    sql.queryQueue = [
      [
        {
          day_index: 0,
          recipient_account_id: 'giver',
          part_index: 1,
          units: '2',
          sats: '3',
          paid_at: '2026-11-11T12:00:00.000Z',
        },
        {
          day_index: 1,
          recipient_account_id: 'giver',
          part_index: 2,
          units: 4,
          sats: 5,
          paid_at: new Date(6),
        },
      ],
      [{ part_index: 3 }],
      [],
      [{ units: '6', sats: '7', paid_at: '2026-11-12T12:00:00.000Z' }],
      [],
      [],
      [],
      [{ units: 6, sats: 10, paid_at: new Date(11) }],
    ];
    const store = new PostgresMessageStore(sql);
    expect(await store.listRepaymentParts('m1')).toEqual([
      {
        messageId: 'm1',
        dayIndex: 0,
        recipientAccountId: 'giver',
        partIndex: 1,
        units: 2n,
        sats: 3,
        paidAt: new Date('2026-11-11T12:00:00.000Z'),
      },
      {
        messageId: 'm1',
        dayIndex: 1,
        recipientAccountId: 'giver',
        partIndex: 2,
        units: 4n,
        sats: 5,
        paidAt: new Date(6),
      },
    ]);
    const row = {
      messageId: 'm1',
      dayIndex: 2,
      recipientAccountId: 'giver',
      partIndex: 3,
      units: 6n,
      sats: 7,
      shareUnits: 10n,
      paidAt: new Date(8),
    };
    expect(await store.markRepaymentPartPaid(row)).toEqual(row);
    expect(sql.queries[1]?.params).toEqual(['m1', 2, 'giver', 3, '6', 7, new Date(8), '10']);
    expect(await store.markRepaymentPartPaid(row)).toEqual({
      messageId: 'm1',
      dayIndex: 2,
      recipientAccountId: 'giver',
      partIndex: 3,
      units: 6n,
      sats: 7,
      paidAt: new Date('2026-11-12T12:00:00.000Z'),
    });
    expect(await store.markRepaymentPartPaid({ ...row, partIndex: 4 })).toBeUndefined();
    expect(await store.markRepaymentPartPaid({ ...row, partIndex: 5 })).toBeUndefined();
  });

  it('returns a Date-backed idempotent Postgres repayment part', async () => {
    const paidAt = new Date('2026-11-12T12:00:00.000Z');
    const sql = new MockSql();
    sql.queryQueue = [[], [{ units: '6', sats: '7', paid_at: paidAt }]];
    const store = new PostgresMessageStore(sql);

    expect(
      await store.markRepaymentPartPaid({
        messageId: 'm1',
        dayIndex: 2,
        recipientAccountId: 'giver',
        partIndex: 3,
        units: 6n,
        sats: 7,
        shareUnits: 10n,
        paidAt: new Date('2026-11-11T12:00:00.000Z'),
      }),
    ).toEqual({
      messageId: 'm1',
      dayIndex: 2,
      recipientAccountId: 'giver',
      partIndex: 3,
      units: 6n,
      sats: 7,
      paidAt,
    });
  });

  it('checks exact Postgres claim-only identities for legacy and part invoices', async () => {
    const sql = new MockSql();
    sql.queryQueue = [[{ claim_only: true }], [{ claim_only: 't' }], [{ claim_only: false }]];
    const store = new PostgresMessageStore(sql);
    const legacy = {
      kind: 'legacy' as const,
      messageId: '11111111-1111-4111-8111-111111111111',
      dayIndex: 2,
      recipientAccountId: '22222222-2222-4222-8222-222222222222',
    };
    expect(await store.isClaimOnlyRepaymentInvoice(null, legacy)).toBe(false);
    expect(await store.isClaimOnlyRepaymentInvoice('AA', legacy)).toBe(true);
    const part = {
      kind: 'part' as const,
      messageId: legacy.messageId,
      dayIndex: 2,
      recipientAccountId: legacy.recipientAccountId,
      partIndex: 3,
      units: 5n,
      sats: 7,
    };
    expect(await store.isClaimOnlyRepaymentInvoice('BB', part)).toBe(true);
    expect(await store.isClaimOnlyRepaymentInvoice('CC', part)).toBe(false);
    expect(sql.queries[0]?.params).toEqual(['aa', legacy.messageId, 2, legacy.recipientAccountId]);
    expect(sql.queries[1]?.text).toContain('settled.part_index = $5::integer');
    expect(sql.queries[1]?.params).toEqual([
      'bb',
      legacy.messageId,
      2,
      legacy.recipientAccountId,
      3,
      '5',
      7,
    ]);
  });

  it('settles both Postgres repayment forms and leaves a foreign claim untouched', async () => {
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    const legacySql = new MockSql();
    legacySql.queryQueue = [[{ receipt_event_id: 'legacy-receipt' }], [{ due_sats: '10' }]];
    expect(
      await new PostgresMessageStore(legacySql).settleRepaymentPayment(
        'AA',
        'legacy-receipt',
        paidAt,
        {
          kind: 'legacy',
          messageId: 'm1',
          dayIndex: 0,
          recipientAccountId: 'giver',
          dueSats: 10,
          paidAt,
        },
      ),
    ).toBe(true);
    expect(legacySql.queries[1]?.text).toMatch(/INSERT INTO message_repayment/);
    expect(legacySql.queries[1]?.text).toContain('WITH exact AS');
    expect(legacySql.queries[1]?.text).toContain('AND due_sats = $4::bigint');
    expect(legacySql.queries[1]?.text).toContain('RETURNING due_sats');

    const legacyConflictSql = new MockSql();
    legacyConflictSql.queryQueue = [[{ receipt_event_id: 'legacy-conflict' }], []];
    expect(
      await new PostgresMessageStore(legacyConflictSql).settleRepaymentPayment(
        'AC',
        'legacy-conflict',
        paidAt,
        {
          kind: 'legacy',
          messageId: 'm1',
          dayIndex: 0,
          recipientAccountId: 'giver',
          dueSats: 10,
          paidAt,
        },
      ),
    ).toBe(false);
    expect(legacyConflictSql.queries[1]?.text).toContain('message_repayment_part');
    expect(legacyConflictSql.executes.at(-1)).toEqual({
      text: `DELETE FROM nostr_zap_payment
             WHERE payment_hash = $1::text AND receipt_event_id = $2::text`,
      params: ['ac', 'legacy-conflict'],
    });

    const partSql = new MockSql();
    partSql.queryQueue = [[{ receipt_event_id: 'part-receipt' }], [{ part_index: 0 }]];
    expect(
      await new PostgresMessageStore(partSql).settleRepaymentPayment(
        'BB',
        'part-receipt',
        paidAt,
        {
          kind: 'part',
          messageId: 'm2',
          dayIndex: 0,
          recipientAccountId: 'giver',
          partIndex: 0,
          units: 4n,
          sats: 4,
          shareUnits: 10n,
          paidAt,
        },
        true,
      ),
    ).toBe(true);
    expect(partSql.queries[1]?.text).toMatch(/message_repayment_part/);

    const underpricedSql = new MockSql();
    underpricedSql.transaction = async (run) => run(underpricedSql);
    underpricedSql.queryQueue = [[]];
    expect(
      await new PostgresMessageStore(underpricedSql).settleRepaymentPayment(
        'BC',
        'underpriced-receipt',
        paidAt,
        {
          kind: 'part',
          messageId: 'm-underpriced',
          dayIndex: 0,
          recipientAccountId: 'giver',
          partIndex: 0,
          units: 10n,
          sats: 5,
          shareUnits: 10n,
          paidAt,
        },
        true,
      ),
    ).toBe(false);
    expect(underpricedSql.queries).toHaveLength(1);
    expect(underpricedSql.queries[0]?.text).toMatch(/pg_advisory_xact_lock/);

    const conflictSql = new MockSql();
    conflictSql.queryQueue = [
      [{ receipt_event_id: 'conflicting-receipt' }],
      [],
      [{ units: '5', sats: '50', paid_at: paidAt }],
    ];
    expect(
      await new PostgresMessageStore(conflictSql).settleRepaymentPayment(
        'DD',
        'conflicting-receipt',
        paidAt,
        {
          kind: 'part',
          messageId: 'm4',
          dayIndex: 0,
          recipientAccountId: 'giver',
          partIndex: 0,
          units: 4n,
          sats: 40,
          shareUnits: 10n,
          paidAt,
        },
      ),
    ).toBe(false);
    expect(conflictSql.executes.at(-1)).toEqual({
      text: `DELETE FROM nostr_zap_payment
             WHERE payment_hash = $1::text AND receipt_event_id = $2::text`,
      params: ['dd', 'conflicting-receipt'],
    });

    const foreignSql = new MockSql();
    foreignSql.queryQueue = [[], [{ receipt_event_id: 'someone-else' }]];
    expect(
      await new PostgresMessageStore(foreignSql).settleRepaymentPayment('CC', 'ours', paidAt, {
        kind: 'legacy',
        messageId: 'm3',
        dayIndex: 0,
        recipientAccountId: 'giver',
        dueSats: 1,
        paidAt,
      }),
    ).toBe(false);
    expect(foreignSql.executes).toHaveLength(0);

    const existingSql = new MockSql();
    existingSql.queryQueue = [[], [{ receipt_event_id: 'ours' }], [{ due_sats: '1' }]];
    expect(
      await new PostgresMessageStore(existingSql).settleRepaymentPayment('CE', 'ours', paidAt, {
        kind: 'legacy',
        messageId: 'm5',
        dayIndex: 0,
        recipientAccountId: 'survivor',
        dueSats: 1,
        paidAt,
      }),
    ).toBe(true);
    expect(existingSql.queries).toHaveLength(3);
    expect(existingSql.queries[2]?.text).toContain('INSERT INTO message_repayment');

    const mergedLegacySql = new MockSql();
    mergedLegacySql.queryQueue = [
      [],
      [{ receipt_event_id: 'merged-legacy' }],
      [],
      [{ claim_only: false }],
    ];
    expect(
      await new PostgresMessageStore(mergedLegacySql).settleRepaymentPayment(
        'CF',
        'merged-legacy',
        paidAt,
        {
          kind: 'legacy',
          messageId: 'm6',
          dayIndex: 0,
          recipientAccountId: 'survivor',
          dueSats: 1,
          paidAt,
        },
      ),
    ).toBe(true);
    expect(mergedLegacySql.queries[3]?.text).toContain('FROM message_repayment AS settled');

    const mergedPartSql = new MockSql();
    mergedPartSql.queryQueue = [
      [],
      [{ receipt_event_id: 'merged-part' }],
      [],
      [],
      [{ claim_only: false }],
    ];
    expect(
      await new PostgresMessageStore(mergedPartSql).settleRepaymentPayment(
        'D0',
        'merged-part',
        paidAt,
        {
          kind: 'part',
          messageId: 'm7',
          dayIndex: 0,
          recipientAccountId: 'survivor',
          partIndex: 3,
          units: 1n,
          sats: 1,
          shareUnits: 1n,
          paidAt,
        },
        true,
      ),
    ).toBe(true);
    expect(mergedPartSql.queries[4]?.text).toContain('settled.part_index = $5::integer');
    expect(mergedPartSql.queries[4]?.text).toContain('settled.units = $6::bigint');
    expect(mergedPartSql.queries[4]?.text).toContain('settled.sats = $7::bigint');

    const existingConflictSql = new MockSql();
    existingConflictSql.queryQueue = [
      [],
      [{ receipt_event_id: 'existing-conflict' }],
      [],
      [{ claim_only: true }],
    ];
    expect(
      await new PostgresMessageStore(existingConflictSql).settleRepaymentPayment(
        'D1',
        'existing-conflict',
        paidAt,
        {
          kind: 'legacy',
          messageId: 'm8',
          dayIndex: 0,
          recipientAccountId: 'survivor',
          dueSats: 1,
          paidAt,
        },
      ),
    ).toBe(false);
    expect(existingConflictSql.executes).toEqual([]);

    const existingPartConflictSql = new MockSql();
    existingPartConflictSql.queryQueue = [
      [],
      [{ receipt_event_id: 'existing-part-conflict' }],
      [],
      [{ units: '2', sats: '2', paid_at: paidAt }],
      [{ claim_only: 't' }],
    ];
    expect(
      await new PostgresMessageStore(existingPartConflictSql).settleRepaymentPayment(
        'D2',
        'existing-part-conflict',
        paidAt,
        {
          kind: 'part',
          messageId: 'm9',
          dayIndex: 0,
          recipientAccountId: 'survivor',
          partIndex: 0,
          units: 1n,
          sats: 1,
          shareUnits: 1n,
          paidAt,
        },
        true,
      ),
    ).toBe(false);
    expect(existingPartConflictSql.executes).toEqual([]);
  });

  it('keeps the exact Postgres close timestamp in one snapshot-and-update statement', async () => {
    const missing = new MockSql();
    missing.queryQueue = [[]];
    expect(
      await new PostgresMessageStore(missing).closeCredit('missing', new Date(1)),
    ).toBeUndefined();

    const fiat = new MockSql();
    fiat.queryQueue = [
      [
        {
          goal_funded_at: '2026-11-11T12:00:00.123789Z',
          goal_closed_at: new Date('2026-11-11T12:00:00.123Z'),
        },
      ],
    ];
    const closed = await new PostgresMessageStore(fiat).closeCredit('credit', new Date(2), true);
    expect(closed).toEqual({
      fundedAt: new Date('2026-11-11T12:00:00.123789Z'),
      closedAt: new Date('2026-11-11T12:00:00.123Z'),
    });
    expect(fiat.executes).toEqual([]);
    expect(fiat.queries).toHaveLength(1);
    expect(fiat.queries[0]?.params).toEqual(['credit']);
    expect(fiat.queries[0]?.text.match(/clock_timestamp\(\)/g)).toHaveLength(1);
    expect(fiat.queries[0]?.text).toContain('receipt.recorded_at <= updated.goal_closed_at');
    expect(fiat.queries[0]?.text).toContain('INSERT INTO message_credit_payer_snapshot');
    expect(fiat.queries[0]?.text).not.toContain('$2::timestamptz');

    const existingCloseAt = '2026-11-10T08:00:00.000Z';
    const alreadyClosed = new MockSql();
    alreadyClosed.queryQueue = [
      [
        {
          goal_funded_at: new Date(existingCloseAt),
          goal_closed_at: existingCloseAt,
        },
      ],
    ];
    expect(
      await new PostgresMessageStore(alreadyClosed).closeCredit('credit', new Date(0), true),
    ).toEqual({ fundedAt: new Date(existingCloseAt), closedAt: new Date(existingCloseAt) });
    expect(alreadyClosed.queries[0]?.params).toEqual(['credit']);

    const raced = new MockSql();
    raced.queryQueue = [[]];
    expect(
      await new PostgresMessageStore(raced).closeCredit('credit', new Date(2)),
    ).toBeUndefined();
  });

  it('maps Postgres closed-at strings and dates and lists attempts for one message', async () => {
    const mappedSql = new MockSql();
    mappedSql.nextRows = [
      {
        id: 'm1',
        name: 'Ada',
        text: 'closed',
        created_at: new Date(0),
        has_photo: false,
        goal_closed_at: '2026-11-11T12:00:00.000Z',
        goal_debt_frozen: true,
      },
    ];
    expect(await new PostgresMessageStore(mappedSql).getById('m1')).toMatchObject({
      goalClosedAt: new Date('2026-11-11T12:00:00.000Z'),
      goalDebtFrozen: true,
    });

    const closedAt = new Date('2026-11-12T12:00:00.000Z');
    const datedSql = new MockSql();
    datedSql.nextRows = [
      {
        id: 'm2',
        name: 'Bea',
        text: 'already parsed',
        created_at: new Date(0),
        has_photo: false,
        goal_closed_at: closedAt,
      },
    ];
    expect((await new PostgresMessageStore(datedSql).getById('m2'))?.goalClosedAt).toBe(closedAt);

    const attemptsSql = new MockSql();
    attemptsSql.nextRows = [
      {
        id: 'invoice',
        created_at: new Date(1),
        message_id: 'm1',
        payer_account_id: 'payer',
        author_account_id: 'author',
        amount_sats: '2',
        lightning_address: null,
        zap_request: null,
        result: 'ok',
        http_status: 200,
        pr: 'lnbc',
        payment_hash: null,
        description: null,
        description_hash: null,
        is_nip57_invoice: false,
        lnurl_response: null,
      },
    ];
    const attempts = await new PostgresMessageStore(attemptsSql).listInvoiceAttemptsForMessage(
      'm1',
    );
    expect(attempts[0]?.amountSats).toBe(2);
    expect(attemptsSql.queries[0]?.params).toEqual(['m1']);
  });
});
