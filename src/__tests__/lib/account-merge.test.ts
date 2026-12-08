import { describe, expect, it } from 'vitest';
import { mergeAccounts, type MergeDb } from '@/lib/account-merge';

const FROM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INTO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROFILE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const FINAL = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

interface RecordedQuery {
  text: string;
  params: readonly unknown[];
}

interface FakeLockRow {
  id: string;
  is_platform: boolean;
  role: string;
  profile_message_id: string | null;
}

interface FakeCatalogColumn {
  schema_name: string;
  table_name: string;
  column_name: string;
}

interface FakeShopRow {
  id: string;
  account_id: string;
  status: 'open' | 'accepted' | 'paid' | 'ended';
  closed_at: string | null;
}

interface FakeDatabaseOptions {
  fromId?: string;
  intoId?: string;
  platform?: boolean;
  bothGrants?: boolean;
  /** Live welcome leases held by the two locked accounts. */
  welcomeReservations?: readonly { account_id: string }[];
  shopPayments?: readonly { id: string }[];
  /** Stateful `shop_payment` rows: the open check filters them and the column move updates them. */
  shopRows?: FakeShopRow[];
  lock?: readonly FakeLockRow[];
  fromRole?: string;
  intoRole?: string;
  fromProfile?: string | null;
  intoProfile?: string | null;
  intoPlatform?: boolean;
  composite?: readonly { constraint_name: string }[];
  columns?: readonly FakeCatalogColumn[];
  verifyExists?: readonly { exists: boolean }[];
  messageCount?: readonly { n: number }[];
  /** Rows still pending after due charges are marked expired (deleted when the survivor still has one). */
  pendingCharges?: readonly { id: string }[];
  /** Rows of the survivor's open shop payment beside the merged account's pending charge. */
  openBesideCharge?: readonly { id: string }[];
  /** Legacy full-share repayments read before the first merge write. */
  legacyRepayments?: readonly {
    message_id: string;
    day_index: number;
    recipient_account_id: string;
    due_sats: number;
    paid_at: Date;
    goal_currency: string | null;
    goal_amount: string | null;
    goal_term_days: number | null;
    goal_debt_frozen?: boolean;
  }[];
  /** Original credit payers used to reconstruct each legacy share. */
  repaymentPayers?: readonly {
    account_id: string;
    sats: number;
    usd: string | null;
    chf: string | null;
    eur: string | null;
    php: string | null;
    debt_frozen?: boolean;
    goal_currency?: string | null;
    snapshot_currency?: string | null;
    snapshot_units?: string | number | null;
  }[];
  /** Anonymous sats returned when legacy debt reconstruction asks for them. */
  unassignedRepaymentSats?: number;
  /** Canonical parts returned while choosing a legacy conversion index. */
  repaymentParts?: readonly {
    day_index: number;
    recipient_account_id: string;
    part_index: number;
    units: number;
    sats: number;
    paid_at: Date;
  }[];
  /** Invoice attempts returned while choosing a legacy conversion index. */
  repaymentInvoiceAttempts?: readonly {
    id: string;
    created_at: Date;
    message_id: string;
    payer_account_id: string;
    author_account_id: string;
    amount_sats: number;
    lightning_address: string | null;
    zap_request: null;
    result: string;
    http_status: number;
    pr: string | null;
    payment_hash: string | null;
    description: string | null;
    description_hash: string | null;
    is_nip57_invoice: boolean;
    lnurl_response: null;
  }[];
  /** Repayable credits where both identities gave and some repayment settled. */
  repaymentConflicts?: readonly { message_id: string }[];
  /** Successful historical repayment invoices involving either identity. */
  historicalRepaymentInvoices?: readonly {
    message_id: string;
    author_account_id: string;
    amount_sats: number;
    description: string;
  }[];
  /** Exact legacy-settlement lookup used by historical invoice checks. */
  exactLegacySettlement?: boolean;
  /** Loan fields used to reconstruct a converted legacy settlement. */
  repaymentContext?: {
    goal_currency: string | null;
    goal_amount: string | null;
    goal_term_days: number | null;
    goal_debt_frozen: boolean;
  };
  /** Existing source/survivor invoices or settled rows with the same immutable part key. */
  partKeyCollisions?: readonly { message_id: string }[];
  /** Successful repayment invoice candidates on affected source-funded credits. */
  openRepaymentInvoices?: readonly {
    message_id: string;
    author_account_id: string;
    amount_sats: number;
    payment_hash: string | null;
    description: string;
    created_at: Date;
    pr: string;
    payment_claimed: boolean;
  }[];
}

function fakeDatabase(options: FakeDatabaseOptions = {}): {
  db: MergeDb;
  queries: RecordedQuery[];
  begins: { n: number };
} {
  const fromId = options.fromId ?? FROM;
  const intoId = options.intoId ?? INTO;
  const queries: RecordedQuery[] = [];
  const begins = { n: 0 };
  const db: MergeDb = {
    async begin(run) {
      begins.n += 1;
      return run({
        async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
          queries.push({ text, params });
          if (text.includes('SELECT affected.message_id')) {
            return [PROFILE, OTHER].map((message_id) => ({
              message_id,
            })) as T[];
          }
          if (
            text.includes('SELECT legacy.message_id') &&
            text.includes('FROM message_repayment AS legacy')
          ) {
            return (options.legacyRepayments ?? []) as T[];
          }
          if (text.includes('WITH payers AS') && text.includes('message_credit_payer_snapshot')) {
            return (options.repaymentPayers ?? []) as T[];
          }
          if (text.includes('payer_account_id IS NULL') && text.includes('SUM(r.sats)')) {
            return [{ sats: options.unassignedRepaymentSats ?? 0 }] as T[];
          }
          if (
            text.includes('FROM message_repayment_part') &&
            text.includes('ORDER BY day_index ASC')
          ) {
            return (options.repaymentParts ?? []) as T[];
          }
          if (text.includes('FROM message_invoice') && text.includes('WHERE message_id = $1')) {
            return (options.repaymentInvoiceAttempts ?? []) as T[];
          }
          if (text.includes('FROM message_invoice AS historical')) {
            return (options.historicalRepaymentInvoices ?? []) as T[];
          }
          if (
            text.includes('FROM message AS credit') &&
            text.includes('FROM message_repayment AS settled')
          ) {
            return (options.repaymentConflicts ?? []) as T[];
          }
          if (
            text.includes('WITH part_invoices AS') &&
            text.includes('survivor.part_index = source.part_index')
          ) {
            return (options.partKeyCollisions ?? []) as T[];
          }
          if (text.includes('FROM message_invoice AS invoice')) {
            return (options.openRepaymentInvoices ?? []) as T[];
          }
          if (text.includes('FROM message_repayment AS settled') && text.includes('AS settled')) {
            return [{ settled: options.exactLegacySettlement === true }] as T[];
          }
          if (
            text.includes('SELECT goal_currency') &&
            text.includes('goal_debt_frozen') &&
            text.includes('FROM message')
          ) {
            return (
              options.repaymentContext === undefined ? [] : [options.repaymentContext]
            ) as T[];
          }
          if (text.includes('FROM pos_charge') && text.includes('FOR UPDATE')) {
            return [];
          }
          if (text.startsWith('SELECT id FROM pos_charge') && text.includes("status = 'pending'")) {
            return (options.pendingCharges ?? []) as T[];
          }
          if (text.includes('FROM shop_payment') && text.includes('FOR UPDATE')) {
            return [];
          }
          if (text.includes("p.status = 'open'")) {
            return (options.openBesideCharge ?? []) as T[];
          }
          if (text.includes('FROM welcome_invoice_reservation')) {
            return (options.welcomeReservations ?? []) as T[];
          }
          if (text.includes('FOR UPDATE')) {
            if (options.lock !== undefined) {
              return options.lock as T[];
            }
            return [
              {
                id: fromId,
                is_platform: options.platform === true,
                role: options.fromRole ?? 'verified',
                profile_message_id: options.fromProfile ?? null,
              },
              {
                id: intoId,
                is_platform: options.intoPlatform === true,
                role: options.intoRole ?? 'verified',
                profile_message_id: options.intoProfile ?? null,
              },
            ] as T[];
          }
          if (text.includes('SELECT account_id FROM funding_grant')) {
            return (options.bothGrants ? [{ account_id: FROM }, { account_id: INTO }] : []) as T[];
          }
          if (text.includes('FROM shop_payment')) {
            if (options.shopRows !== undefined) {
              return options.shopRows
                .filter(
                  (row) =>
                    row.account_id === params[0] && row.status !== 'paid' && row.closed_at === null,
                )
                .slice(0, 1)
                .map((row) => ({ id: row.id })) as T[];
            }
            return (options.shopPayments ?? []) as T[];
          }
          if (
            options.shopRows !== undefined &&
            text === 'UPDATE "public"."shop_payment" SET "account_id" = $1 WHERE "account_id" = $2'
          ) {
            for (const row of options.shopRows) {
              if (row.account_id === params[1]) {
                row.account_id = String(params[0]);
              }
            }
            return [];
          }
          if (text.includes('count(*)')) {
            return (options.messageCount ?? [{ n: 1 }]) as T[];
          }
          if (text.includes('pg_constraint') && text.includes('JOIN LATERAL')) {
            if (options.columns !== undefined) {
              return options.columns as T[];
            }
            return [
              { schema_name: 'public', table_name: 'message', column_name: 'account_id' },
              { schema_name: 'public', table_name: 'message', column_name: 'shop_account_id' },
              {
                schema_name: 'public',
                table_name: 'passkey_credential',
                column_name: 'account_id',
              },
              { schema_name: 'public', table_name: 'auth_session', column_name: 'account_id' },
            ] as T[];
          }
          if (text.includes('pg_constraint') && text.includes('array_length')) {
            return (options.composite ?? []) as T[];
          }
          if (text.includes('SELECT true AS exists FROM trust_edge')) {
            return (options.verifyExists ?? []) as T[];
          }
          return [];
        },
      });
    },
  };
  return { db, queries, begins };
}

/** Index of the lock on all of the merged account's charge rows. */
function chargeLockIndex(queries: readonly RecordedQuery[]): number {
  return queries.findIndex(
    (query) => query.text.includes('FROM pos_charge') && query.text.includes('FOR UPDATE'),
  );
}

/** Index of the read of the merged account's pending charges to delete. */
function doomedReadIndex(queries: readonly RecordedQuery[]): number {
  return queries.findIndex(
    (query) =>
      query.text.startsWith('SELECT id FROM pos_charge') &&
      query.text.includes("status = 'pending'"),
  );
}

describe('mergeAccounts', () => {
  it('takes account then message locks and moves canonical parts without changing indexes', async () => {
    const { db, queries } = fakeDatabase();
    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });

    const snapshot = queries.findIndex((query) =>
      query.text.includes('INSERT INTO message_credit_payer_snapshot'),
    );
    const parts = queries.findIndex(
      (query) =>
        query.text.includes('UPDATE message_repayment_part') &&
        query.text.includes('SET recipient_account_id = $2::uuid'),
    );
    const accountDelete = queries.findIndex((query) =>
      query.text.includes('DELETE FROM account WHERE id = $1'),
    );
    const accountAdvisoryLocks = queries
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => query.params[0] === 21002101);
    const affectedMessageQuery = queries.findIndex((query) =>
      query.text.includes('SELECT affected.message_id'),
    );
    const messageLocks = queries
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => query.params[0] === 21002102);
    const accountRowLocks = queries.findIndex(
      (query) => query.text.includes('FROM account') && query.text.includes('FOR UPDATE'),
    );
    const repaymentRowLocks = queries.findIndex(
      (query) =>
        query.text.includes('FROM message_repayment AS legacy') &&
        query.text.includes('FOR UPDATE OF legacy, message'),
    );

    expect(accountAdvisoryLocks.map(({ index }) => index)).toEqual([0, 1]);
    expect(accountAdvisoryLocks.map(({ query }) => query.params)).toEqual([
      [21002101, FROM],
      [21002101, INTO],
    ]);
    expect(affectedMessageQuery).toBeGreaterThan(accountAdvisoryLocks[1]!.index);
    expect(queries[affectedMessageQuery]?.text).toContain('ORDER BY affected.message_id');
    expect(messageLocks.map(({ query }) => query.params)).toEqual([
      [21002102, PROFILE],
      [21002102, OTHER],
    ]);
    expect(messageLocks[0]!.index).toBeGreaterThan(affectedMessageQuery);
    expect(accountRowLocks).toBeGreaterThan(messageLocks[1]!.index);
    expect(repaymentRowLocks).toBeGreaterThan(accountRowLocks);
    expect(snapshot).toBeGreaterThanOrEqual(0);
    expect(queries[snapshot]?.text).toContain('SUM(units)::bigint');
    expect(queries[snapshot]?.text).toContain('ON CONFLICT (message_id, account_id) DO UPDATE');
    expect(parts).toBeGreaterThan(snapshot);
    expect(queries[parts]?.text).toContain('SET recipient_account_id = $2');
    expect(queries[parts]?.text).not.toContain('part_index');
    expect(parts).toBeLessThan(accountDelete);
    expect(queries[parts]?.params).toEqual([FROM, INTO]);
  });

  it('locks invoice and receipt messages for either identity before account rows', async () => {
    const { db, queries } = fakeDatabase();

    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });

    const accountAdvisoryLocks = queries
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => query.params[0] === 21002101);
    const affectedMessageQuery = queries.findIndex((query) =>
      query.text.includes('SELECT affected.message_id'),
    );
    const messageLocks = queries
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => query.params[0] === 21002102);
    const accountLocks = queries.findIndex(
      (query) => query.text.includes('FROM account') && query.text.includes('FOR UPDATE'),
    );
    expect(accountAdvisoryLocks[1]!.index).toBeLessThan(affectedMessageQuery);
    expect(queries[affectedMessageQuery]?.text).toContain('SELECT id AS message_id FROM message');
    expect(queries[affectedMessageQuery]?.text).toContain(
      'account_id = $1::uuid OR account_id = $2::uuid',
    );
    expect(queries[affectedMessageQuery]?.text).toContain('SELECT message_id FROM message_invoice');
    expect(queries[affectedMessageQuery]?.text).toContain('payer_account_id = $1::uuid');
    expect(queries[affectedMessageQuery]?.text).toContain('author_account_id = $2::uuid');
    expect(queries[affectedMessageQuery]?.text).toContain(
      'SELECT message_id FROM nostr_zap_receipt',
    );
    expect(queries[affectedMessageQuery]?.text).toContain(
      'payer_account_id = $1::uuid OR payer_account_id = $2::uuid',
    );
    expect(queries[affectedMessageQuery]?.text).not.toContain('UNION ALL');
    expect(
      queries[affectedMessageQuery]?.text.match(/ORDER BY affected\.message_id/g),
    ).toHaveLength(1);
    expect(messageLocks[0]!.index).toBeGreaterThan(affectedMessageQuery);
    expect(messageLocks[1]!.index).toBeLessThan(accountLocks);
  });

  it('refuses an invoice-or-settlement part-key collision before any write', async () => {
    const { db, queries } = fakeDatabase({
      partKeyCollisions: [{ message_id: '33333333-3333-4333-8333-333333333333' }],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'repayment_unavailable',
    });
    const collision = queries.at(-1);
    const invoiceRefusal = queries.findIndex((query) => query.text.includes('AS payment_claimed'));
    expect(queries.indexOf(collision as RecordedQuery)).toBeGreaterThan(invoiceRefusal);
    expect(collision?.text).toContain('FROM message_invoice AS invoice');
    expect(collision?.text).toContain("invoice.result = 'ok'");
    expect(collision?.text).toContain('invoice.author_account_id = $1::uuid');
    expect(collision?.text).toContain('invoice.author_account_id = $2::uuid');
    expect(collision?.text).toContain('FROM message_repayment_part AS settled');
    expect(collision?.text).toContain('UNION ALL');
    expect(collision?.text).toContain('survivor.part_index = source.part_index');
    expect(collision?.params).toEqual([FROM, INTO]);
    expect(queries.some((query) => /^\s*(UPDATE|DELETE|INSERT)\b/.test(query.text))).toBe(false);
  });

  it('uses oldest ingests to convert a legacy fiat share before merging', async () => {
    const messageId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    const { db, queries } = fakeDatabase({
      legacyRepayments: [
        {
          message_id: messageId,
          day_index: 0,
          recipient_account_id: FROM,
          due_sats: 5000,
          paid_at: paidAt,
          goal_currency: 'USD',
          goal_amount: '2.00',
          goal_term_days: 1,
        },
      ],
      repaymentPayers: [
        { account_id: FROM, sats: 50, usd: '1.00', chf: null, eur: null, php: null },
        { account_id: INTO, sats: 50, usd: '1.00', chf: null, eur: null, php: null },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    const converted = queries.find(
      (query) =>
        query.text.includes('INSERT INTO message_repayment_part') &&
        query.text.includes('$4::integer'),
    );
    const deleted = queries.find(
      (query) =>
        query.text.includes('DELETE FROM message_repayment') && query.params[0] === messageId,
    );
    const identityMove = queries.findIndex((query) =>
      query.text.includes('UPDATE message_repayment_part'),
    );
    const canonicalPayers = queries.find((query) => query.text.includes('nostr_zap_ingest'));

    expect(converted?.params).toEqual([messageId, 0, FROM, 0, '100', 5000, paidAt]);
    expect(converted?.text).toContain('$1::uuid, $2::integer, $3::uuid, $4::integer');
    expect(converted?.text).toContain('$5::bigint, $6::bigint, $7::timestamptz');
    expect(canonicalPayers?.text).toContain('ORDER BY created_at ASC, id ASC');
    expect(canonicalPayers?.text).not.toContain('ORDER BY created_at DESC');
    expect(canonicalPayers?.params).toEqual([messageId, true, false, null, false]);
    expect(deleted?.params).toEqual([messageId, 0, FROM]);
    expect(queries.indexOf(converted as RecordedQuery)).toBeLessThan(identityMove);
  });

  it('allows a second merge after a paid legacy share was converted exactly once', async () => {
    const messageId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    const legacyAttempt = {
      id: '99999999-9999-4999-8999-999999999999',
      created_at: new Date('2026-11-11T11:00:00.000Z'),
      message_id: messageId,
      payer_account_id: PROFILE,
      author_account_id: FROM,
      amount_sats: 100,
      lightning_address: null,
      zap_request: null,
      result: 'ok',
      http_status: 200,
      pr: 'paid-legacy',
      payment_hash: 'ab'.repeat(32),
      description: `repay:0:${FROM}`,
      description_hash: null,
      is_nip57_invoice: true,
      lnurl_response: null,
    } as const;
    const first = fakeDatabase({
      legacyRepayments: [
        {
          message_id: messageId,
          day_index: 0,
          recipient_account_id: FROM,
          due_sats: 100,
          paid_at: paidAt,
          goal_currency: 'BTC',
          goal_amount: '100',
          goal_term_days: 1,
          goal_debt_frozen: false,
        },
      ],
      repaymentPayers: [
        { account_id: FROM, sats: 100, usd: null, chf: null, eur: null, php: null },
      ],
      repaymentInvoiceAttempts: [legacyAttempt],
      historicalRepaymentInvoices: [
        {
          message_id: messageId,
          author_account_id: FROM,
          amount_sats: 100,
          description: legacyAttempt.description,
        },
      ],
      exactLegacySettlement: true,
    });
    await expect(
      mergeAccounts(first.db, { from: FROM, into: INTO, verify: 'into' }),
    ).resolves.toEqual({ ok: true, messages: 1 });
    expect(
      first.queries.filter((query) => query.text.includes('INSERT INTO message_repayment_part')),
    ).toHaveLength(1);

    const movedAttempt = { ...legacyAttempt, author_account_id: INTO };
    const second = fakeDatabase({
      fromId: INTO,
      intoId: FINAL,
      repaymentParts: [
        {
          day_index: 1,
          recipient_account_id: FINAL,
          part_index: 0,
          units: 1,
          sats: 1,
          paid_at: paidAt,
        },
        {
          day_index: 0,
          recipient_account_id: INTO,
          part_index: 0,
          units: 100,
          sats: 100,
          paid_at: paidAt,
        },
      ],
      repaymentInvoiceAttempts: [movedAttempt],
      historicalRepaymentInvoices: [
        {
          message_id: messageId,
          author_account_id: INTO,
          amount_sats: 100,
          description: legacyAttempt.description,
        },
      ],
      repaymentContext: {
        goal_currency: 'BTC',
        goal_amount: '100',
        goal_term_days: 1,
        goal_debt_frozen: false,
      },
      repaymentPayers: [
        { account_id: INTO, sats: 100, usd: null, chf: null, eur: null, php: null },
      ],
    });
    await expect(
      mergeAccounts(second.db, { from: INTO, into: FINAL, verify: 'into' }),
    ).resolves.toEqual({ ok: true, messages: 1 });
    expect(
      second.queries.filter((query) => query.text.includes('INSERT INTO message_repayment_part')),
    ).toHaveLength(0);
    expect(
      second.queries.filter((query) => query.text.includes('DELETE FROM message_repayment')),
    ).toHaveLength(0);
    expect(second.queries).toContainEqual({
      text: `UPDATE message_repayment_part
       SET recipient_account_id = $2::uuid
       WHERE recipient_account_id = $1::uuid`,
      params: [INTO, FINAL],
    });

    const wrongIndex = fakeDatabase({
      fromId: INTO,
      intoId: FINAL,
      repaymentParts: [
        {
          day_index: 0,
          recipient_account_id: INTO,
          part_index: 1,
          units: 100,
          sats: 100,
          paid_at: paidAt,
        },
      ],
      repaymentInvoiceAttempts: [movedAttempt],
      historicalRepaymentInvoices: [
        {
          message_id: messageId,
          author_account_id: INTO,
          amount_sats: 100,
          description: legacyAttempt.description,
        },
      ],
      repaymentContext: {
        goal_currency: 'BTC',
        goal_amount: '100',
        goal_term_days: 1,
        goal_debt_frozen: false,
      },
      repaymentPayers: [
        { account_id: INTO, sats: 100, usd: null, chf: null, eur: null, php: null },
      ],
    });
    await expect(
      mergeAccounts(wrongIndex.db, { from: INTO, into: FINAL, verify: 'into' }),
    ).resolves.toEqual({ ok: false, error: 'repayment_unavailable' });
    expect(
      wrongIndex.queries.some((query) =>
        /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart()),
      ),
    ).toBe(false);

    const unavailableUnits = fakeDatabase({
      fromId: INTO,
      intoId: FINAL,
      repaymentParts: [
        {
          day_index: 0,
          recipient_account_id: INTO,
          part_index: 0,
          units: 100,
          sats: 100,
          paid_at: paidAt,
        },
      ],
      repaymentInvoiceAttempts: [movedAttempt],
      historicalRepaymentInvoices: [
        {
          message_id: messageId,
          author_account_id: INTO,
          amount_sats: 100,
          description: legacyAttempt.description,
        },
      ],
      repaymentContext: {
        goal_currency: 'USD',
        goal_amount: '2.00',
        goal_term_days: 1,
        goal_debt_frozen: false,
      },
      repaymentPayers: [
        { account_id: INTO, sats: 100, usd: null, chf: null, eur: null, php: null },
      ],
    });
    await expect(
      mergeAccounts(unavailableUnits.db, { from: INTO, into: FINAL, verify: 'into' }),
    ).resolves.toEqual({ ok: false, error: 'repayment_unavailable' });
    expect(
      unavailableUnits.queries.some((query) =>
        /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart()),
      ),
    ).toBe(false);
  });

  it('keeps an expired part invoice index distinct through legacy conversion and late receipt', async () => {
    const messageId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    const { db, queries } = fakeDatabase({
      legacyRepayments: [
        {
          message_id: messageId,
          day_index: 0,
          recipient_account_id: FROM,
          due_sats: 100,
          paid_at: paidAt,
          goal_currency: null,
          goal_amount: null,
          goal_term_days: 1,
        },
      ],
      repaymentPayers: [
        { account_id: FROM, sats: 100, usd: null, chf: null, eur: null, php: null },
      ],
      repaymentInvoiceAttempts: [
        {
          id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          created_at: new Date('2026-11-10T12:00:00.000Z'),
          message_id: messageId,
          payer_account_id: OTHER,
          author_account_id: FROM,
          amount_sats: 100,
          lightning_address: null,
          zap_request: null,
          result: 'ok',
          http_status: 200,
          pr: 'expired-part-invoice',
          payment_hash: 'expired-part-hash',
          description: `repayp:0:${FROM}:0:100:200`,
          description_hash: null,
          is_nip57_invoice: true,
          lnurl_response: null,
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    const converted = queries.find(
      (query) =>
        query.text.includes('INSERT INTO message_repayment_part') && query.params[0] === messageId,
    );
    expect(converted?.params).toEqual([messageId, 0, FROM, 1, '100', 100, paidAt]);
    expect(converted?.text).toContain('$4::integer');
    expect(
      queries.filter(
        (query) =>
          query.text.includes('FROM message_invoice') &&
          query.text.includes('WHERE message_id = $1') &&
          query.params[0] === messageId,
      ),
    ).toHaveLength(1);
  });

  it('reconstructs frozen fiat legacy debt from named snapshots without anonymous sats', async () => {
    const messageId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const paidAt = new Date('2026-11-11T12:00:00.000Z');
    const { db, queries } = fakeDatabase({
      legacyRepayments: [
        {
          message_id: messageId,
          day_index: 0,
          recipient_account_id: INTO,
          due_sats: 4000,
          paid_at: paidAt,
          goal_currency: 'USD',
          goal_amount: '9.99',
          goal_term_days: 1,
          goal_debt_frozen: true,
        },
      ],
      repaymentPayers: [
        {
          account_id: INTO,
          sats: 40,
          usd: null,
          chf: null,
          eur: null,
          php: null,
          debt_frozen: true,
          goal_currency: 'USD',
          snapshot_currency: 'USD',
          snapshot_units: 40,
        },
      ],
      unassignedRepaymentSats: 60,
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    const converted = queries.find(
      (query) =>
        query.text.includes('INSERT INTO message_repayment_part') && query.params[0] === messageId,
    );
    expect(converted?.params).toEqual([messageId, 0, INTO, 0, '40', 4000, paidAt]);
    expect(queries.some((query) => query.text.includes('payer_account_id IS NULL'))).toBe(false);
  });

  it('refuses a merge without writes when legacy loan units cannot be reconstructed', async () => {
    const messageId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const { db, queries } = fakeDatabase({
      legacyRepayments: [
        {
          message_id: messageId,
          day_index: 0,
          recipient_account_id: FROM,
          due_sats: 5000,
          paid_at: new Date('2026-11-11T12:00:00.000Z'),
          goal_currency: 'USD',
          goal_amount: null,
          goal_term_days: 1,
        },
      ],
      repaymentPayers: [{ account_id: FROM, sats: 50, usd: null, chf: null, eur: null, php: null }],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'repayment_unavailable',
    });
    expect(
      queries.some((query) => /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart())),
    ).toBe(false);

    const missingShare = fakeDatabase({
      legacyRepayments: [
        {
          message_id: messageId,
          day_index: 9,
          recipient_account_id: FROM,
          due_sats: 5000,
          paid_at: new Date('2026-11-11T12:00:00.000Z'),
          goal_currency: 'USD',
          goal_amount: '1.00',
          goal_term_days: 1,
        },
      ],
      repaymentPayers: [
        { account_id: FROM, sats: 50, usd: '1.00', chf: null, eur: null, php: null },
      ],
    });
    await expect(
      mergeAccounts(missingShare.db, { from: FROM, into: INTO, verify: 'into' }),
    ).resolves.toEqual({ ok: false, error: 'repayment_unavailable' });
    expect(
      missingShare.queries.some((query) =>
        /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart()),
      ),
    ).toBe(false);
  });

  it('refuses without writes when both accounts gave to a credit with a settled repayment', async () => {
    const messageId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const { db, queries } = fakeDatabase({
      repaymentConflicts: [{ message_id: messageId }],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'repayment_unavailable',
    });
    const conflict = queries.find((query) => query.text.includes('source_gift'));
    expect(conflict?.params).toEqual([FROM, INTO]);
    expect(conflict?.text).toContain('credit.goal_repayable IS TRUE');
    expect(conflict?.text).toContain('source_gift.payer_account_id = $1');
    expect(conflict?.text).toContain('survivor_gift.payer_account_id = $2');
    expect(conflict?.text).toContain('source_gift.recorded_at <= credit.goal_funded_at');
    expect(conflict?.text).toContain('survivor_gift.recorded_at <= credit.goal_funded_at');
    expect(conflict?.text).toContain('FROM message_repayment AS settled');
    expect(conflict?.text).toContain('FROM message_repayment_part AS settled_part');
    expect(
      queries.some((query) => /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart())),
    ).toBe(false);
  });

  it('refuses a payable source invoice when only the source funded the credit', async () => {
    const { db, queries } = fakeDatabase({
      openRepaymentInvoices: [
        {
          message_id: PROFILE,
          author_account_id: INTO,
          amount_sats: 100,
          payment_hash: null,
          description: `repay:0:${INTO}`,
          created_at: new Date(),
          pr: 'lnbc-open-repayment',
          payment_claimed: false,
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'repayment_unavailable',
    });
    const open = queries.find((query) => query.text.includes('FROM message_invoice AS invoice'));
    expect(open?.params).toEqual([FROM, INTO]);
    expect(open?.text).toContain('source_gift.payer_account_id = $1');
    expect(open?.text).not.toContain('survivor_gift');
    expect(open?.text).toContain("invoice.description LIKE 'repay:%:' || $1::text");
    expect(open?.text).toContain("invoice.description LIKE 'repayp:%:' || $1::text || ':%'");
    expect(open?.text).toContain("invoice.description LIKE 'repay:%:' || $2::text");
    expect(open?.text).toContain("invoice.description LIKE 'repayp:%:' || $2::text || ':%'");
    expect(open?.text).toContain('AS payment_claimed');
    expect(
      queries.some((query) => /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart())),
    ).toBe(false);
  });

  it.each([
    ['part', `repayp:0:${FROM}:1:100:200`],
    ['legacy', `repay:0:${FROM}`],
  ])(
    'refuses an expired unpaid %s invoice for either identity without exact settlement',
    async (_kind, description) => {
      const { db, queries } = fakeDatabase({
        openRepaymentInvoices: [
          {
            message_id: PROFILE,
            author_account_id: FROM,
            amount_sats: 100,
            payment_hash: null,
            description,
            created_at: new Date(0),
            pr: 'expired-unpaid-repayment',
            payment_claimed: false,
          },
        ],
        historicalRepaymentInvoices: [
          {
            message_id: PROFILE,
            author_account_id: FROM,
            amount_sats: 100,
            description,
          },
        ],
        repaymentContext: {
          goal_currency: 'BTC',
          goal_amount: '100',
          goal_term_days: 1,
          goal_debt_frozen: false,
        },
        repaymentPayers: [
          { account_id: FROM, sats: 100, usd: null, chf: null, eur: null, php: null },
        ],
      });

      await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
        ok: false,
        error: 'repayment_unavailable',
      });
      const openRefusal = queries.findIndex((query) => query.text.includes('AS payment_claimed'));
      const historicalRefusal = queries.findIndex((query) =>
        query.text.includes('FROM message_invoice AS historical'),
      );
      const partCollisionRefusal = queries.findIndex((query) =>
        query.text.includes('WITH part_invoices AS'),
      );
      const historical = queries[historicalRefusal];
      expect(partCollisionRefusal).toBeGreaterThan(openRefusal);
      expect(historicalRefusal).toBeGreaterThan(partCollisionRefusal);
      expect(historical?.params).toEqual([FROM, INTO]);
      expect(historical?.text).toContain('credit.goal_repayable IS TRUE');
      expect(historical?.text).toContain("historical.result = 'ok'");
      expect(historical?.text).toContain("historical.description LIKE 'repay:%'");
      expect(historical?.text).toContain("historical.description LIKE 'repayp:%'");
      expect(historical?.text).toContain('historical.author_account_id = $1::uuid');
      expect(historical?.text).toContain('historical.author_account_id = $2::uuid');
      expect(historical?.text).toContain("historical.description LIKE 'repay:%:' || $1::text");
      expect(historical?.text).toContain(
        "historical.description LIKE 'repayp:%:' || $2::text || ':%'",
      );
      expect(historical?.text).toContain('ORDER BY historical.created_at, historical.id');
      expect(historical?.text).not.toContain('historical.payment_hash');
      expect(historical?.text).not.toContain('historical.pr');
      expect(historical?.text).not.toContain('FROM message_repayment AS settled');
      expect(
        queries.some((query) => /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart())),
      ).toBe(false);
    },
  );

  it('refuses an expired claim-only sibling part by its exact part index', async () => {
    const paymentHash = 'ab'.repeat(32);
    const { db, queries } = fakeDatabase({
      openRepaymentInvoices: [
        {
          message_id: PROFILE,
          author_account_id: INTO,
          amount_sats: 100,
          payment_hash: paymentHash,
          description: `repayp:0:${INTO}:1:100:200`,
          created_at: new Date(0),
          pr: 'expired-repayment',
          payment_claimed: true,
        },
      ],
      repaymentParts: [
        {
          day_index: 0,
          recipient_account_id: INTO,
          part_index: 0,
          units: 100,
          sats: 100,
          paid_at: new Date(0),
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'repayment_unavailable',
    });
    const open = queries.find((query) => query.text.includes('FROM message_invoice AS invoice'));
    expect(open?.text).toContain('AS payment_claimed');
    const exact = queries.find(
      (query) =>
        query.text.includes('FROM message_repayment_part') &&
        query.text.includes('ORDER BY day_index ASC'),
    );
    expect(exact?.params).toEqual([PROFILE]);
    expect(
      queries.some((query) => /^(?:INSERT|UPDATE|DELETE)\b/.test(query.text.trimStart())),
    ).toBe(false);
  });

  it('allows an expired claimed invoice whose exact part is settled', async () => {
    const { db } = fakeDatabase({
      openRepaymentInvoices: [
        {
          message_id: PROFILE,
          author_account_id: INTO,
          amount_sats: 100,
          payment_hash: 'cd'.repeat(32),
          description: `repayp:0:${INTO}:1:100:200`,
          created_at: new Date(0),
          pr: 'expired-settled-repayment',
          payment_claimed: true,
        },
      ],
      repaymentParts: [
        {
          day_index: 0,
          recipient_account_id: INTO,
          part_index: 1,
          units: 100,
          sats: 100,
          paid_at: new Date(0),
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
  });

  it('ignores malformed repayment-like descriptions in the merge scan', async () => {
    const { db } = fakeDatabase({
      openRepaymentInvoices: [
        {
          message_id: PROFILE,
          author_account_id: INTO,
          amount_sats: 100,
          payment_hash: null,
          description: 'repay:not-canonical',
          created_at: new Date(),
          pr: 'malformed-repayment',
          payment_claimed: false,
        },
      ],
      historicalRepaymentInvoices: [
        {
          message_id: PROFILE,
          author_account_id: INTO,
          amount_sats: 100,
          description: 'repay:not-canonical',
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
  });

  it('moves message.shop_account_id to the surviving account, so a shop stays listed', async () => {
    const { db, queries } = fakeDatabase();
    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });
    expect(queries).toContainEqual({
      text: 'UPDATE "public"."message" SET "shop_account_id" = $1 WHERE "shop_account_id" = $2',
      params: [INTO, FROM],
    });
    expect(queries.some((query) => query.text.includes('shop_identity'))).toBe(false);
  });

  it('moves catalog foreign keys after disambiguation and deletes the source account', async () => {
    const { db, queries, begins } = fakeDatabase();

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });

    expect(begins.n).toBe(1);
    const contentFingerprint = queries.findIndex((query) => query.text.includes('SET content_fp'));
    const messageAccount = queries.findIndex((query) =>
      query.text.includes('UPDATE "public"."message" SET "account_id"'),
    );
    expect(contentFingerprint).toBeGreaterThanOrEqual(0);
    expect(messageAccount).toBeGreaterThan(contentFingerprint);
    const walletCollision = queries.findIndex((query) =>
      query.text.includes('DELETE FROM wallet_payment AS src'),
    );
    const posCollision = queries.findIndex(
      (query) => query.text.includes('FROM pos_charge') && query.text.includes('FOR UPDATE'),
    );
    const catalog = queries.findIndex(
      (query) => query.text.includes('pg_constraint') && query.text.includes('JOIN LATERAL'),
    );
    expect(walletCollision).toBeGreaterThanOrEqual(0);
    expect(posCollision).toBeGreaterThanOrEqual(0);
    expect(walletCollision).toBeGreaterThan(posCollision);
    expect(walletCollision).toBeLessThan(catalog);
    expect(queries[walletCollision]?.params).toEqual([FROM, INTO]);
    expect(queries[walletCollision]?.text).toContain('dst.payment_id = src.payment_id');
    const transferCollision = queries.findIndex((query) =>
      query.text.includes('DELETE FROM wallet_transfer AS src'),
    );
    const transferReconcile = queries.findIndex((query) =>
      query.text.includes('UPDATE wallet_transfer AS dst'),
    );
    expect(transferReconcile).toBeGreaterThan(walletCollision);
    expect(transferReconcile).toBeLessThan(transferCollision);
    expect(queries[transferReconcile]?.text).toContain(
      'CASE WHEN src.state_from_src THEN src.status ELSE dst.status END',
    );
    expect(queries[transferReconcile]?.text).toContain(
      "WHEN src.status <> 'pending' AND dst.status = 'pending' THEN true",
    );
    expect(queries[transferReconcile]?.text).toContain(
      'WHEN src.transfer_updated_at IS NOT NULL THEN true',
    );
    expect(queries[transferReconcile]?.text).toContain(
      'WHEN dst.transfer_updated_at IS NOT NULL THEN false',
    );
    expect(queries[transferReconcile]?.text).toContain("WHEN src.status = 'completed'");
    expect(queries[transferReconcile]?.text).toContain("AND src.direction = 'out'");
    expect(queries[transferReconcile]?.text).toContain("AND src.type = 'transfer'");
    expect(queries[transferReconcile]?.text).toContain("WHEN dst.status = 'completed'");
    expect(queries[transferReconcile]?.text).toContain('ELSE src.last_seen_at > dst.last_seen_at');
    expect(queries[transferReconcile]?.text).toContain(
      'first_seen_at = LEAST(src.first_seen_at, dst.first_seen_at)',
    );
    expect(queries[transferReconcile]?.text).toContain(
      'last_seen_at = GREATEST(src.last_seen_at, dst.last_seen_at)',
    );
    expect(transferCollision).toBeGreaterThan(walletCollision);
    expect(transferCollision).toBeLessThan(catalog);
    expect(queries[transferCollision]?.params).toEqual([FROM, INTO]);
    expect(queries[transferCollision]?.text).toContain('dst.transfer_id = src.transfer_id');
    expect(queries[transferCollision]?.text).toContain('dst.wallet_pubkey = src.wallet_pubkey');
    const tokenReconcile = queries.findIndex((query) =>
      query.text.includes('UPDATE wallet_token_transaction AS dst'),
    );
    const tokenDelete = queries.findIndex((query) =>
      query.text.includes('DELETE FROM wallet_token_transaction AS src'),
    );
    expect(tokenReconcile).toBeGreaterThan(transferCollision);
    expect(tokenReconcile).toBeLessThan(tokenDelete);
    expect(queries[tokenReconcile]?.text).toContain(
      'CASE WHEN src.last_seen_at > dst.last_seen_at THEN src.status ELSE dst.status END',
    );
    expect(queries[tokenReconcile]?.text).toContain(
      'CASE WHEN src.projection_from_src THEN src.direction ELSE dst.direction END',
    );
    expect(queries[tokenReconcile]?.text).toContain(
      'WHEN src.resolved_input_count <> dst.resolved_input_count',
    );
    expect(queries[tokenReconcile]?.text).toContain(
      'first_seen_at = LEAST(src.first_seen_at, dst.first_seen_at)',
    );
    const sourceLeaseDelete = queries.findIndex((query) =>
      query.text.includes('DELETE FROM welcome_invoice_reservation AS src'),
    );
    const destinationLeaseDelete = queries.findIndex((query) =>
      query.text.includes('DELETE FROM welcome_invoice_reservation AS dst'),
    );
    expect(sourceLeaseDelete).toBeGreaterThan(tokenDelete);
    expect(destinationLeaseDelete).toBeGreaterThan(sourceLeaseDelete);
    expect(queries[sourceLeaseDelete]?.text).toContain('src.expires_at <= dst.expires_at');
    expect(queries[destinationLeaseDelete]?.text).toContain('src.expires_at > dst.expires_at');
    expect(queries[sourceLeaseDelete]?.params).toEqual([FROM, INTO]);
    expect(queries[destinationLeaseDelete]?.params).toEqual([FROM, INTO]);
    expect(
      queries.some(
        (query) =>
          query.text.includes('UPDATE welcome_invoice_reservation') &&
          query.text.includes('reservation_id'),
      ),
    ).toBe(false);
    const syncReconcile = queries.findIndex((query) =>
      query.text.includes('UPDATE wallet_transfer_sync AS dst'),
    );
    const syncDelete = queries.findIndex((query) =>
      query.text.includes('DELETE FROM wallet_transfer_sync AS src'),
    );
    expect(syncReconcile).toBeGreaterThan(tokenDelete);
    expect(syncReconcile).toBeLessThan(syncDelete);
    expect(queries[syncReconcile]?.text).toContain(
      'last_full_sync_at = GREATEST(src.last_full_sync_at, dst.last_full_sync_at)',
    );
    const walletSelfCounterparty = queries.findIndex((query) =>
      query.text.includes('SET counterparty_account_id = NULL'),
    );
    expect(walletSelfCounterparty).toBeGreaterThan(walletCollision);
    expect(walletSelfCounterparty).toBeLessThan(catalog);
    expect(queries[walletSelfCounterparty]?.params).toEqual([FROM, INTO]);
    expect(queries[walletSelfCounterparty]?.text).toContain('counterparty_account_id IN ($1, $2)');
    const transferSelfCounterparty = queries.findIndex((query) =>
      query.text.includes('UPDATE wallet_transfer SET counterparty_account_id = NULL'),
    );
    expect(transferSelfCounterparty).toBeGreaterThan(walletSelfCounterparty);
    expect(transferSelfCounterparty).toBeLessThan(catalog);
    expect(queries[transferSelfCounterparty]?.params).toEqual([FROM, INTO]);
    expect(queries.some((query) => query.text.includes('DELETE FROM auth_session'))).toBe(true);
    expect(queries).toContainEqual({
      text: 'UPDATE "public"."passkey_credential" SET "account_id" = $1 WHERE "account_id" = $2',
      params: [INTO, FROM],
    });
    expect(
      queries.some(
        (query) =>
          query.text.includes("DELETE FROM trust_edge WHERE subject_id = $1 AND kind = 'verify'") &&
          query.params.length === 1 &&
          query.params[0] === FROM,
      ),
    ).toBe(true);
    expect(queries.some((query) => query.text.includes('DELETE FROM account WHERE id = $1'))).toBe(
      true,
    );
    expect(
      queries.some(
        (query) => query.text.includes('dst.account_a = LEAST(') && query.text.includes('$2::uuid'),
      ),
    ).toBe(true);
    expect(
      queries.some(
        (query) => query.text.includes('SET account_a = LEAST(') && query.text.includes('$2::uuid'),
      ),
    ).toBe(true);
    expect(queries.some((query) => /THEN \$2(?!::uuid)/.test(query.text))).toBe(false);
  });

  it('deletes the source social recovery rows before the challenge move and the catalog loop', async () => {
    const { db, queries } = fakeDatabase();

    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });

    const deletes = [
      'DELETE FROM recovery_share WHERE account_id = $1',
      'DELETE FROM held_share_box WHERE account_id = $1',
      'UPDATE held_share_box SET owner_account_id = NULL WHERE owner_account_id = $1',
      'DELETE FROM pending_recovery WHERE account_id = $1',
      'DELETE FROM previous_wallet WHERE account_id = $1',
      "DELETE FROM passkey_challenge WHERE account_id = $1 AND type = 'recovery'",
      "DELETE FROM nostr_retired_key WHERE owner_type = 'account' AND owner_id = $1::text",
    ].map((text) => queries.findIndex((query) => query.text === text));
    const challengeMove = queries.findIndex(
      (query) =>
        query.text === 'UPDATE passkey_challenge SET account_id = $2 WHERE account_id = $1',
    );
    const catalog = queries.findIndex(
      (query) => query.text.includes('pg_constraint') && query.text.includes('JOIN LATERAL'),
    );
    expect(deletes.every((index) => index >= 0)).toBe(true);
    expect([...deletes].sort((a, b) => a - b)).toEqual(deletes);
    for (const index of deletes) {
      expect(queries[index]?.params).toEqual([FROM]);
      expect(index).toBeLessThan(challengeMove);
      expect(index).toBeLessThan(catalog);
    }
  });

  it('deletes the source held-share boxes before the catalog loop could move them', async () => {
    const { db, queries } = fakeDatabase({
      columns: [{ schema_name: 'public', table_name: 'held_share_box', column_name: 'account_id' }],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });

    const deleted = queries.findIndex(
      (query) => query.text === 'DELETE FROM held_share_box WHERE account_id = $1',
    );
    const moved = queries.findIndex(
      (query) =>
        query.text ===
        'UPDATE "public"."held_share_box" SET "account_id" = $1 WHERE "account_id" = $2',
    );
    expect(queries[deleted]?.params).toEqual([FROM]);
    // The catalog loop still runs over the table, but no source row is left to move.
    expect(deleted).toBeGreaterThanOrEqual(0);
    expect(deleted).toBeLessThan(moved);
  });

  it('locks the two account rows in id order, as a held-share label does', async () => {
    const { db, queries } = fakeDatabase();

    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });

    const lock = queries.find(
      (query) => query.text.includes('FROM account') && query.text.includes('FOR UPDATE'),
    );
    expect(lock?.text.replace(/\s+/g, ' ')).toContain(
      'WHERE id = $1::uuid OR id = $2::uuid ORDER BY id FOR UPDATE',
    );
  });

  it('clears owner labels naming the source before the catalog loop could move them to the survivor', async () => {
    const { db, queries } = fakeDatabase({
      columns: [
        { schema_name: 'public', table_name: 'held_share_box', column_name: 'account_id' },
        { schema_name: 'public', table_name: 'held_share_box', column_name: 'owner_account_id' },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });

    const cleared = queries.findIndex(
      (query) =>
        query.text ===
        'UPDATE held_share_box SET owner_account_id = NULL WHERE owner_account_id = $1',
    );
    const moved = queries.findIndex(
      (query) =>
        query.text ===
        'UPDATE "public"."held_share_box" SET "owner_account_id" = $1 WHERE "owner_account_id" = $2',
    );
    expect(queries[cleared]?.params).toEqual([FROM]);
    expect(cleared).toBeGreaterThanOrEqual(0);
    // The catalog loop still runs over the column, but no label names the source any more.
    expect(cleared).toBeLessThan(moved);
  });

  it('clears the source free first post mark before moving messages when the survivor has one', async () => {
    const { db, queries } = fakeDatabase();

    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });

    const firstPostFree = queries.findIndex((query) =>
      query.text.includes('SET first_post_free = NULL'),
    );
    const messageAccount = queries.findIndex((query) =>
      query.text.includes('UPDATE "public"."message" SET "account_id"'),
    );
    expect(firstPostFree).toBeGreaterThanOrEqual(0);
    expect(queries[firstPostFree]?.params).toEqual([FROM, INTO]);
    expect(queries[firstPostFree]?.text).toContain('dst.account_id = $2');
    expect(queries[firstPostFree]?.text).toContain('dst.first_post_free IS TRUE');
    expect(messageAccount).toBeGreaterThan(firstPostFree);
  });

  it('copies earlier join time and consent onto the survivor before deleting the source', async () => {
    const { db, queries } = fakeDatabase();

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });

    const history = queries.findIndex(
      (query) =>
        query.text.includes('LEAST(survivor.created_at, source.created_at)') &&
        query.text.includes(
          'wallet_required = survivor.wallet_required OR source.wallet_required',
        ) &&
        query.text.includes('survivor.id = $2'),
    );
    const deleted = queries.findIndex((query) =>
      query.text.includes('DELETE FROM account WHERE id = $1'),
    );
    expect(history).toBeGreaterThanOrEqual(0);
    expect(deleted).toBeGreaterThan(history);
    expect(queries[history]?.params).toEqual([FROM, INTO]);
    expect(queries[history]?.text).toContain(
      'wallet_intro_seen = survivor.wallet_intro_seen OR source.wallet_intro_seen',
    );
    expect(queries[history]?.text).not.toContain('SET name');
    expect(queries[history]?.text).not.toContain('username =');
    expect(queries[history]?.text).not.toContain('location =');
    expect(queries[history]?.text).not.toContain('lightning_address =');
  });

  it('keeps the source verify edge when requested', async () => {
    const { db, queries } = fakeDatabase();

    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'from' });

    expect(
      queries.some(
        (query) =>
          query.text.includes("DELETE FROM trust_edge WHERE subject_id = $1 AND kind = 'verify'") &&
          query.params.length === 1 &&
          query.params[0] === INTO,
      ),
    ).toBe(true);
    const moved = queries.find((query) =>
      query.text.includes(
        "UPDATE trust_edge SET subject_id = $2 WHERE subject_id = $1 AND kind = 'verify'",
      ),
    );
    expect(moved?.params).toEqual([FROM, INTO]);
  });

  it('returns same_account without opening a transaction', async () => {
    const { db, begins } = fakeDatabase();

    await expect(mergeAccounts(db, { from: FROM, into: FROM, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'same_account',
    });
    expect(begins.n).toBe(0);
  });

  it('refuses a platform account before any delete', async () => {
    const { db, queries } = fakeDatabase({ platform: true });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'platform',
    });
    expect(queries.some((query) => query.text.includes('DELETE FROM account'))).toBe(false);
  });

  it('refuses two funding grants before any delete', async () => {
    const { db, queries } = fakeDatabase({ bothGrants: true });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'both_grants',
    });
    expect(queries.some((query) => query.text.includes('DELETE FROM account'))).toBe(false);
  });

  it('refuses two live welcome leases before any write', async () => {
    const { db, queries } = fakeDatabase({
      welcomeReservations: [{ account_id: FROM }, { account_id: INTO }],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'welcome_invoice_open',
    });
    const check = queries.find((query) => query.text.includes('FROM welcome_invoice_reservation'));
    expect(check?.text).toContain('expires_at > now()');
    expect(check?.text).toContain('FOR UPDATE');
    expect(queries.some((query) => /^\s*(UPDATE|DELETE|INSERT)\b/.test(query.text))).toBe(false);
  });

  it('refuses while the merged account has a shop payment that is neither paid nor closed', async () => {
    const { db, queries } = fakeDatabase({ shopPayments: [{ id: 'sp-open' }] });
    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'shop_payment_open',
    });
    const check = queries.find((query) => query.text.includes('FROM shop_payment'));
    expect(check?.params).toEqual([FROM]);
    expect(check?.text).toContain("status <> 'paid' AND closed_at IS NULL");
    expect(queries.at(-1)).toBe(check);
    expect(queries.some((query) => /^\s*(UPDATE|DELETE|INSERT)\b/.test(query.text))).toBe(false);
  });

  it('moves paid or closed shop payments with the account', async () => {
    const shopRows: FakeShopRow[] = [
      { id: 'sp-paid', account_id: FROM, status: 'paid', closed_at: null },
      { id: 'sp-closed', account_id: FROM, status: 'ended', closed_at: '2026-10-17T10:00:00Z' },
      {
        id: 'sp-accepted-closed',
        account_id: FROM,
        status: 'accepted',
        closed_at: '2026-10-17T10:00:00Z',
      },
      { id: 'sp-into', account_id: INTO, status: 'open', closed_at: null },
    ];
    const { db, queries } = fakeDatabase({
      shopRows,
      columns: [
        { schema_name: 'public', table_name: 'message', column_name: 'account_id' },
        { schema_name: 'public', table_name: 'shop_payment', column_name: 'account_id' },
      ],
    });
    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    // The open check passes on paid or closed rows, and the column move takes them along.
    expect(shopRows.map((row) => [row.id, row.account_id])).toEqual([
      ['sp-paid', INTO],
      ['sp-closed', INTO],
      ['sp-accepted-closed', INTO],
      ['sp-into', INTO],
    ]);
    const move = queries.find(
      (query) =>
        query.text ===
        'UPDATE "public"."shop_payment" SET "account_id" = $1 WHERE "account_id" = $2',
    );
    expect(move?.params).toEqual([INTO, FROM]);
    const check = queries.findIndex((query) => query.text.includes('FROM shop_payment'));
    const grants = queries.findIndex((query) =>
      query.text.includes('SELECT account_id FROM funding_grant'),
    );
    expect(check).toBeGreaterThan(grants);
    expect(queries.findIndex((query) => query.text.includes('count(*)'))).toBeGreaterThan(check);
    // The merged account's payment rows are locked in id order after both
    // account rows and the charge lock, and before the catalog update moves them.
    const paymentLock = queries.findIndex(
      (query) => query.text.includes('FROM shop_payment') && query.text.includes('FOR UPDATE'),
    );
    expect(queries[paymentLock]?.params).toEqual([FROM]);
    expect(queries[paymentLock]?.text.replace(/\s+/g, ' ').trim()).toBe(
      'SELECT id FROM shop_payment WHERE account_id = $1 ORDER BY id FOR UPDATE',
    );
    expect(paymentLock).toBeGreaterThan(
      queries.findIndex(
        (query) => query.text.includes('FROM account') && query.text.includes('FOR UPDATE'),
      ),
    );
    expect(paymentLock).toBeGreaterThan(
      queries.findIndex(
        (query) => query.text.includes('FROM pos_charge') && query.text.includes('FOR UPDATE'),
      ),
    );
    expect(paymentLock).toBeLessThan(
      queries.findIndex((query) => query.text.startsWith('UPDATE "public"."shop_payment"')),
    );
  });

  it('refuses while the merged account has an unexpired pending charge and the survivor an open shop payment but no unexpired pending charge', async () => {
    const { db, queries } = fakeDatabase({ openBesideCharge: [{ id: 'sp-into-open' }] });
    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'shop_payment_open',
    });
    const check = queries.at(-1);
    expect(check?.params).toEqual([FROM, INTO]);
    const flat = (check?.text ?? '').replace(/\s+/g, ' ').trim();
    expect(flat).toBe(
      "SELECT p.id FROM shop_payment AS p WHERE p.account_id = $2 AND p.status = 'open' AND EXISTS ( SELECT 1 FROM pos_charge AS c WHERE c.account_id = $1 AND c.status = 'pending' AND c.expires_at > now() ) AND NOT EXISTS ( SELECT 1 FROM pos_charge AS s WHERE s.account_id = $2 AND s.status = 'pending' AND s.expires_at > now() ) LIMIT 1",
    );
    // Checked under account advisory locks, affected message locks, and both
    // account row locks, after the source's own check and before any write.
    expect(queries[0]?.text).toContain('pg_advisory_xact_lock');
    expect(
      queries.findIndex(
        (query) => query.text.includes('FROM account') && query.text.includes('FOR UPDATE'),
      ),
    ).toBeGreaterThan(0);
    expect(queries.filter((query) => query.text.includes('FROM shop_payment'))).toHaveLength(2);
    expect(queries.some((query) => /^\s*(UPDATE|DELETE|INSERT)\b/.test(query.text))).toBe(false);
  });

  it('goes on when the check finds no refusal (the survivor has its own pending charge): the merged account’s charge is deleted', async () => {
    const { db, queries } = fakeDatabase({ pendingCharges: [{ id: 'c-from-1' }] });
    const result = await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });
    expect(result.ok).toBe(true);
    const check = queries.findIndex((query) => query.text.includes("p.status = 'open'"));
    const lock = chargeLockIndex(queries);
    expect(check).toBeGreaterThanOrEqual(0);
    expect(lock).toBeGreaterThan(check);
    expect(queries[lock + 5]).toEqual({
      text: 'DELETE FROM pos_charge WHERE id = ANY($1::uuid[])',
      params: ['{"c-from-1"}'],
    });
    // The survivor's shop payments are not written.
    expect(queries.some((query) => /UPDATE shop_payment/.test(query.text))).toBe(false);
  });

  it('locks all of the merged account’s charges in id order, then its payments, then deletes the pending charge’s invoice rows and the charge by the read ids', async () => {
    const { db, queries } = fakeDatabase({
      pendingCharges: [{ id: 'c-from-1' }, { id: 'c-from-2' }],
    });
    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });
    const lock = chargeLockIndex(queries);
    expect(lock).toBeGreaterThanOrEqual(0);
    // Every charge row of the merged account, pending or not, in id order:
    // the deleted charge and the ones the catalog update moves.
    expect(queries[lock]).toEqual({
      text: `SELECT id FROM pos_charge
       WHERE account_id = $1 OR account_id = $2
       ORDER BY id
       FOR UPDATE`,
      params: [FROM, INTO],
    });
    // It is the only charge lock, and it comes before the payment lock.
    expect(
      queries.filter(
        (query) => query.text.includes('FROM pos_charge') && query.text.includes('FOR UPDATE'),
      ),
    ).toHaveLength(1);
    // Payments next, before any charge write, in id order.
    expect(queries[lock + 1]).toEqual({
      text: `SELECT id FROM shop_payment
       WHERE account_id = $1
       ORDER BY id
       FOR UPDATE`,
      params: [FROM],
    });
    // Due pending rows stop being pending before the collision read.
    expect(queries[lock + 2]?.params).toEqual([FROM, INTO]);
    expect((queries[lock + 2]?.text ?? '').replace(/\s+/g, ' ').trim()).toBe(
      "UPDATE pos_charge SET status = 'expired' WHERE account_id IN ($1, $2) AND status = 'pending' AND expires_at <= now()",
    );
    // Then only charges that are still unexpired, rows already held, and only
    // while the kept account still has an unexpired one.
    expect(doomedReadIndex(queries)).toBe(lock + 3);
    expect(queries[lock + 3]?.params).toEqual([FROM, INTO]);
    expect((queries[lock + 3]?.text ?? '').replace(/\s+/g, ' ').trim()).toBe(
      "SELECT id FROM pos_charge WHERE account_id = $1 AND status = 'pending' AND expires_at > now() AND EXISTS ( SELECT 1 FROM pos_charge WHERE account_id = $2 AND status = 'pending' AND expires_at > now() ) ORDER BY id",
    );
    expect(queries[lock + 4]).toEqual({
      text: 'DELETE FROM pos_charge_invoice WHERE charge_id = ANY($1::uuid[])',
      params: ['{"c-from-1","c-from-2"}'],
    });
    expect(queries[lock + 5]).toEqual({
      text: 'DELETE FROM pos_charge WHERE id = ANY($1::uuid[])',
      params: ['{"c-from-1","c-from-2"}'],
    });
  });

  it('locks the charge rows before the payment rows and writes neither before both locks', async () => {
    const { db, queries } = fakeDatabase({
      pendingCharges: [{ id: 'c-from-1' }],
      columns: [
        { schema_name: 'public', table_name: 'pos_charge', column_name: 'account_id' },
        { schema_name: 'public', table_name: 'shop_payment', column_name: 'account_id' },
      ],
    });
    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });
    const chargeLock = chargeLockIndex(queries);
    const paymentLock = queries.findIndex(
      (query) => query.text.includes('FROM shop_payment') && query.text.includes('FOR UPDATE'),
    );
    const chargeWrites = queries
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => /^(UPDATE|DELETE FROM) ("public"\.)?"?pos_charge"?\b/.test(query.text))
      .map(({ index }) => index);
    const paymentWrites = queries
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => /^UPDATE ("public"\.)?"?shop_payment"?\b/.test(query.text))
      .map(({ index }) => index);
    expect(chargeWrites).toHaveLength(3);
    expect(paymentWrites).toHaveLength(1);
    expect(chargeLock).toBeLessThan(paymentLock);
    for (const index of [...chargeWrites, ...paymentWrites]) {
      expect(index).toBeGreaterThan(paymentLock);
    }
    // The catalog update writes the merged account's remaining charges too.
    expect(queries).toContainEqual({
      text: 'UPDATE "public"."pos_charge" SET "account_id" = $1 WHERE "account_id" = $2',
      params: [INTO, FROM],
    });
  });

  it('deletes no charge when the lock finds no pending charge to drop', async () => {
    const { db, queries } = fakeDatabase();
    await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });
    expect(
      queries.some(
        (query) => query.text.includes('FROM pos_charge') && query.text.includes('FOR UPDATE'),
      ),
    ).toBe(true);
    expect(queries.some((query) => query.text.includes('DELETE FROM pos_charge'))).toBe(false);
  });

  it('rejects a composite account foreign key before deleting the source', async () => {
    const { db, queries } = fakeDatabase({ composite: [{ constraint_name: 'account_pair_fk' }] });

    let thrown: unknown;
    try {
      await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown instanceof Error ? thrown.message : undefined).toBe(
      'composite account foreign key',
    );
    expect(queries.some((query) => query.text.includes('DELETE FROM account WHERE'))).toBe(false);
  });

  it('rejects a catalog identifier that fails the public allowlist', async () => {
    const { db } = fakeDatabase({
      columns: [{ schema_name: 'public', table_name: 'Message', column_name: 'account_id' }],
    });

    let thrown: unknown;
    try {
      await mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown instanceof Error ? thrown.message : undefined).toBe(
      'invalid account foreign key identifier',
    );
  });

  it('promotes a basis survivor that already has a verify edge', async () => {
    const { db, queries } = fakeDatabase({ intoRole: 'basis', verifyExists: [{ exists: true }] });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    expect(queries).toContainEqual({
      text: "UPDATE account SET role = 'verified' WHERE id = $1 AND role = 'basis'",
      params: [INTO],
    });
  });

  it('leaves a basis survivor without a verify edge on the basis role', async () => {
    const { db, queries } = fakeDatabase({ intoRole: 'basis', verifyExists: [] });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    expect(queries).not.toContainEqual({
      text: "UPDATE account SET role = 'verified' WHERE id = $1 AND role = 'basis'",
      params: [INTO],
    });
  });

  it('copies the source profile pointer onto a survivor that has none', async () => {
    const { db, queries } = fakeDatabase({ fromProfile: PROFILE });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    const copied = queries.findIndex(
      (query) =>
        query.text === 'UPDATE account SET profile_message_id = $1 WHERE id = $2' &&
        query.params[0] === PROFILE &&
        query.params[1] === INTO,
    );
    const cleared = queries.findIndex((query) =>
      query.text.includes('SET profile_message_id = NULL'),
    );
    const deleted = queries.findIndex((query) => query.text.includes('DELETE FROM account WHERE'));
    expect(copied).toBeGreaterThan(cleared);
    expect(copied).toBeLessThan(deleted);
    expect(queries[copied]?.params).toEqual([PROFILE, INTO]);
  });

  it('refuses a platform survivor before any delete', async () => {
    const { db, queries } = fakeDatabase({ intoPlatform: true });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'platform',
    });
    expect(queries.some((query) => query.text.includes('DELETE FROM account'))).toBe(false);
  });

  it('returns zero messages when the count query yields no row', async () => {
    const { db } = fakeDatabase({ messageCount: [] });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 0,
    });
  });

  it('returns not_found when the lock query misses one account', async () => {
    const { db, queries, begins } = fakeDatabase({
      lock: [
        {
          id: FROM,
          is_platform: false,
          role: 'verified',
          profile_message_id: null,
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(begins.n).toBe(1);
    expect(queries.some((query) => query.text.includes('DELETE FROM account'))).toBe(false);
  });

  it('returns not_found when the lock set is size 2 but from is missing', async () => {
    const { db, queries, begins } = fakeDatabase({
      lock: [
        {
          id: INTO,
          is_platform: false,
          role: 'verified',
          profile_message_id: null,
        },
        {
          id: OTHER,
          is_platform: false,
          role: 'verified',
          profile_message_id: null,
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(begins.n).toBe(1);
    expect(queries.some((query) => query.text.includes('DELETE FROM account WHERE'))).toBe(false);
  });

  it('returns not_found when the lock set is size 2 but into is missing', async () => {
    const { db, queries, begins } = fakeDatabase({
      lock: [
        {
          id: FROM,
          is_platform: false,
          role: 'verified',
          profile_message_id: null,
        },
        {
          id: OTHER,
          is_platform: false,
          role: 'verified',
          profile_message_id: null,
        },
      ],
    });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(begins.n).toBe(1);
    expect(queries.some((query) => query.text.includes('DELETE FROM account WHERE'))).toBe(false);
  });

  it('does not copy a source profile onto a survivor that already has one', async () => {
    const { db, queries } = fakeDatabase({ intoProfile: OTHER });

    await expect(mergeAccounts(db, { from: FROM, into: INTO, verify: 'into' })).resolves.toEqual({
      ok: true,
      messages: 1,
    });
    expect(
      queries.some(
        (query) => query.text === 'UPDATE account SET profile_message_id = $1 WHERE id = $2',
      ),
    ).toBe(false);
    expect(queries.some((query) => query.text.includes('SET profile_message_id = NULL'))).toBe(
      true,
    );
  });
});
