import { describe, expect, it } from 'vitest';
import type { SqlClient } from '@/lib/auth/sql';
import {
  InMemorySparkInvoiceStore,
  MEMBER_SPARK_CLAIM_LEASE_MS,
  MEMBER_SPARK_INVOICE_CAP,
  MEMBER_SPARK_PUSH_RETRY_MS,
  PostgresSparkInvoiceStore,
  SPARK_INVOICE_SCHEMA_SQL,
  migrateSparkInvoiceSchema,
  type MemberSparkInvoiceIssue,
  type SparkInvoiceIssue,
} from '@/lib/spark-invoice-store';

const T0 = Date.parse('2026-10-01T12:00:00.000Z');

function issue(partial: Partial<SparkInvoiceIssue> = {}): SparkInvoiceIssue {
  return {
    paymentHash: 'a'.repeat(64),
    invoice: 'spark1a',
    receiverPubkey: `02${'b'.repeat(64)}`,
    amountSats: 21,
    bolt11: 'lnbc21n1',
    zapRequest: '{}',
    createdAt: new Date(T0),
    ...partial,
  };
}

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const HOUR = 60 * 60_000;

function member(partial: Partial<MemberSparkInvoiceIssue> = {}): MemberSparkInvoiceIssue {
  return {
    invoice: 'spark1m',
    kind: 'pay',
    accountId: ACCOUNT,
    receiverPubkey: `02${'c'.repeat(64)}`,
    amountSats: 21,
    createdAt: new Date(T0),
    expiresAt: new Date(T0 + HOUR),
    ...partial,
  };
}

class MockSql implements SqlClient {
  executes: { text: string; params: readonly unknown[] }[] = [];
  queries: { text: string; params: readonly unknown[] }[] = [];
  rows: unknown[] = [];

  async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
    this.queries.push({ text, params });
    return this.rows as T[];
  }

  async execute(text: string, params: readonly unknown[] = []): Promise<void> {
    this.executes.push({ text, params });
  }
}

describe('InMemorySparkInvoiceStore', () => {
  it('issues once and returns the stored invoice for the same payment hash', async () => {
    const store = new InMemorySparkInvoiceStore();
    expect(await store.issue(issue())).toBe('spark1a');
    expect(await store.issue(issue({ invoice: 'spark1b' }))).toBe('spark1a');
    const rows = await store.listOpen(new Date(0));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invoice: 'spark1a',
      status: 'open',
      transferId: null,
      receiptEventId: null,
    });
  });

  it('moves createdAt forward only for a newer issue of an open row', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(issue());
    await store.issue(issue({ createdAt: new Date(T0 - 1000) }));
    expect((await store.listOpen(new Date(0)))[0]?.createdAt.getTime()).toBe(T0);
    await store.issue(issue({ createdAt: new Date(T0 + 1000) }));
    expect((await store.listOpen(new Date(0)))[0]?.createdAt.getTime()).toBe(T0 + 1000);
    expect(await store.markSettled('a'.repeat(64), 'ff', 'e1')).toBe(true);
    expect(await store.issue(issue({ createdAt: new Date(T0 + 5000) }))).toBe('spark1a');
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  it('lists open rows in the window oldest first and returns copies', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(issue({ paymentHash: 'c', invoice: 'c', createdAt: new Date(T0 + 2) }));
    await store.issue(issue({ paymentHash: 'b', invoice: 'b', createdAt: new Date(T0 + 1) }));
    await store.issue(issue({ paymentHash: 'old', invoice: 'old', createdAt: new Date(T0 - 1) }));
    await store.issue(issue({ paymentHash: 'done', invoice: 'done', createdAt: new Date(T0 + 3) }));
    await store.markSettled('done', null, 'e');
    const rows = await store.listOpen(new Date(T0));
    expect(rows.map((r) => r.paymentHash)).toEqual(['b', 'c']);
    rows[0]?.createdAt.setTime(0);
    expect((await store.listOpen(new Date(T0)))[0]?.createdAt.getTime()).toBe(T0 + 1);
  });

  it('settles an open row once', async () => {
    const store = new InMemorySparkInvoiceStore();
    expect(await store.markSettled('missing', 'ff', 'e')).toBe(false);
    await store.issue(issue());
    expect(await store.markSettled('a'.repeat(64), 'ff', 'e1')).toBe(true);
    expect(await store.markSettled('a'.repeat(64), 'ee', 'e2')).toBe(false);
  });

  it('reads rows by payment hash, open and settled, as copies', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(issue({ paymentHash: 'a', invoice: 'ia' }));
    await store.issue(issue({ paymentHash: 'b', invoice: 'ib' }));
    await store.issue(issue({ paymentHash: 'c', invoice: 'ic' }));
    await store.markSettled('b', null, 'e');
    const rows = await store.listByPaymentHashes(['b', 'a', 'missing']);
    expect(rows.map((r) => [r.paymentHash, r.status])).toEqual([
      ['a', 'open'],
      ['b', 'settled'],
    ]);
    rows[0]?.createdAt.setTime(0);
    expect((await store.listByPaymentHashes(['a']))[0]?.createdAt.getTime()).toBe(T0);
    expect(await store.listByPaymentHashes([])).toEqual([]);
  });

  it('pages through the older open rows and returns only those with a sent transfer', async () => {
    const sentTime = new Date(T0 - 5);
    const store = new InMemorySparkInvoiceStore(
      new Map([
        // Stored by the wallet app in another case and with spaces.
        [' IB ', sentTime],
        ['ic', null],
        ['settled', sentTime],
        ['fresh', sentTime],
      ]),
    );
    const at = new Date(T0 - 10);
    await store.issue(issue({ paymentHash: 'c', invoice: 'ic', createdAt: at }));
    await store.issue(issue({ paymentHash: 'b', invoice: 'ib', createdAt: at }));
    await store.issue(issue({ paymentHash: 'a', invoice: 'ia', createdAt: new Date(T0 - 20) }));
    await store.issue(issue({ paymentHash: 's', invoice: 'settled', createdAt: at }));
    await store.markSettled('s', null, 'e');
    await store.issue(issue({ paymentHash: 'f', invoice: 'fresh', createdAt: new Date(T0) }));

    const since = new Date(T0 - 20);
    const first = await store.listSentBefore(since, new Date(T0), null, 2);
    expect(first.rows.map((r) => r.paymentHash)).toEqual(['b']);
    expect(first.next).toEqual({ createdAt: at, paymentHash: 'b' });
    const second = await store.listSentBefore(since, new Date(T0), first.next, 2);
    expect(second.rows.map((r) => r.paymentHash)).toEqual(['c']);
    expect(second.next).toBeNull();
    const empty = { rows: [], next: null };
    expect(await store.listSentBefore(new Date(0), new Date(0), null, 2)).toEqual(empty);
    // Every open row but the fresh one was issued before this lower bound.
    expect(await store.listSentBefore(new Date(T0 - 9), new Date(T0), null, 2)).toEqual(empty);

    expect(await store.sentAt('b')).toEqual(sentTime);
    expect(await store.sentAt('c')).toBeNull();
    expect(await store.sentAt('a')).toBeNull();
    expect(await store.sentAt('missing')).toBeNull();
  });

  it('names the sent transfer of a row', async () => {
    const store = new InMemorySparkInvoiceStore(new Map(), new Map([[' IB ', 'id-b']]));
    await store.issue(issue({ paymentHash: 'b', invoice: 'ib' }));
    expect(await store.sentTransferId('b')).toBe('id-b');
    expect(await store.sentTransferId('missing')).toBeNull();
  });
});

describe('InMemorySparkInvoiceStore member invoices', () => {
  it('stores a member invoice once and lists it while open and unexpired', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member());
    await store.issueMember(member({ amountSats: 99 }));
    expect(await store.listOpenMember(new Date(T0))).toEqual([
      { ...member(), status: 'open', claimedAt: null },
    ]);
    expect(await store.listOpenMember(new Date(T0 + HOUR))).toEqual([]);
  });

  it('keeps only the newest open invoices of one account', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member({ invoice: 'other', accountId: 'b', createdAt: new Date(T0) }));
    for (let i = 0; i <= MEMBER_SPARK_INVOICE_CAP; i += 1) {
      await store.issueMember(
        member({ invoice: `m${String(i).padStart(2, '0')}`, createdAt: new Date(T0 + i) }),
      );
    }
    const open = await store.listOpenMember(new Date(T0));
    expect(open.map((row) => row.invoice)).not.toContain('m00');
    expect(open.filter((row) => row.accountId === ACCOUNT)).toHaveLength(MEMBER_SPARK_INVOICE_CAP);
    expect(open[0]?.invoice).toBe('other');
  });

  it('keeps the stored invoice even when it is not the newest', async () => {
    const store = new InMemorySparkInvoiceStore();
    for (let i = 0; i < MEMBER_SPARK_INVOICE_CAP; i += 1) {
      await store.issueMember(
        member({ invoice: `m${String(i).padStart(2, '0')}`, createdAt: new Date(T0 + 10 + i) }),
      );
    }
    await store.issueMember(member({ invoice: 'late', createdAt: new Date(T0) }));
    const open = (await store.listOpenMember(new Date(T0))).map((row) => row.invoice);
    expect(open).toHaveLength(MEMBER_SPARK_INVOICE_CAP);
    expect(open).toContain('late');
    expect(open).not.toContain('m00');
  });

  it('does not count notified invoices against the cap', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member({ invoice: 'paid', createdAt: new Date(T0 - 1) }));
    expect(await store.claimMemberNotified('paid', new Date(T0))).toBe(true);
    expect(await store.completeMemberNotified('paid', new Date(T0))).toBe(true);
    for (let i = 0; i < MEMBER_SPARK_INVOICE_CAP; i += 1) {
      await store.issueMember(
        member({ invoice: `m${String(i).padStart(2, '0')}`, createdAt: new Date(T0) }),
      );
    }
    expect(await store.listOpenMember(new Date(T0))).toHaveLength(MEMBER_SPARK_INVOICE_CAP);
    expect(await store.pruneMember(new Date(T0 + HOUR))).toBe(MEMBER_SPARK_INVOICE_CAP + 1);
  });

  it('claims an open member invoice once and returns copies', async () => {
    const store = new InMemorySparkInvoiceStore();
    expect(await store.claimMemberNotified('spark1m', new Date(T0))).toBe(false);
    await store.issueMember(member());
    const listed = await store.listOpenMember(new Date(T0));
    listed[0]?.createdAt.setTime(0);
    listed[0]?.expiresAt.setTime(0);
    expect((await store.listOpenMember(new Date(T0)))[0]?.expiresAt.getTime()).toBe(T0 + HOUR);
    expect(await store.claimMemberNotified('spark1m', new Date(T0))).toBe(true);
    expect(await store.claimMemberNotified('spark1m', new Date(T0))).toBe(false);
    expect(await store.listOpenMember(new Date(T0))).toEqual([]);
  });

  it('does not claim an expired member invoice', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member());
    expect(await store.claimMemberNotified('spark1m', new Date(T0 + HOUR))).toBe(false);
    expect(await store.listOpenMember(new Date(T0))).toHaveLength(1);
  });

  it('releases its own claim back to open once and keeps the claim time', async () => {
    const store = new InMemorySparkInvoiceStore();
    const claimedAt = new Date(T0);
    expect(await store.releaseMemberNotified('spark1m', claimedAt)).toBe(false);
    await store.issueMember(member());
    expect(await store.releaseMemberNotified('spark1m', claimedAt)).toBe(false);
    expect(await store.claimMemberNotified('spark1m', claimedAt)).toBe(true);
    expect(await store.releaseMemberNotified('spark1m', new Date(T0 + 1))).toBe(false);
    expect(await store.releaseMemberNotified('spark1m', claimedAt)).toBe(true);
    expect(await store.releaseMemberNotified('spark1m', claimedAt)).toBe(false);
    // Released, it is no longer polled at the coordinator but due for a retry at once.
    expect(await store.listOpenMember(new Date(T0))).toEqual([]);
    expect(await store.listRetryMember(new Date(T0))).toEqual([
      { ...member(), status: 'open', claimedAt },
    ]);
  });

  it('completes its own claim once, after which the row is never retried', async () => {
    const store = new InMemorySparkInvoiceStore();
    const claimedAt = new Date(T0);
    expect(await store.completeMemberNotified('spark1m', claimedAt)).toBe(false);
    await store.issueMember(member());
    expect(await store.completeMemberNotified('spark1m', claimedAt)).toBe(false);
    expect(await store.claimMemberNotified('spark1m', claimedAt)).toBe(true);
    expect(await store.completeMemberNotified('spark1m', new Date(T0 + 1))).toBe(false);
    expect(await store.completeMemberNotified('spark1m', claimedAt)).toBe(true);
    expect(await store.completeMemberNotified('spark1m', claimedAt)).toBe(false);
    const later = new Date(T0 + MEMBER_SPARK_CLAIM_LEASE_MS);
    expect(await store.listRetryMember(later)).toEqual([]);
    expect(await store.claimMemberNotified('spark1m', later)).toBe(false);
    expect(await store.releaseMemberNotified('spark1m', claimedAt)).toBe(false);
    expect(await store.pruneMember(new Date(T0 + HOUR))).toBe(1);
  });

  it('lets a claim whose push never finished be claimed again once its lease ends', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member());
    expect(await store.claimMemberNotified('spark1m', new Date(T0))).toBe(true);
    const leaseEnd = T0 + MEMBER_SPARK_CLAIM_LEASE_MS;
    expect(await store.listRetryMember(new Date(leaseEnd - 1))).toEqual([]);
    expect(await store.claimMemberNotified('spark1m', new Date(leaseEnd - 1))).toBe(false);
    const due = await store.listRetryMember(new Date(leaseEnd));
    expect(due).toEqual([{ ...member(), status: 'notified', claimedAt: new Date(T0) }]);
    due[0]?.claimedAt?.setTime(0);
    expect(await store.claimMemberNotified('spark1m', new Date(leaseEnd))).toBe(true);
    expect(
      (await store.listRetryMember(new Date(leaseEnd + MEMBER_SPARK_CLAIM_LEASE_MS)))[0],
    ).toMatchObject({ claimedAt: new Date(leaseEnd) });
  });

  it('keeps a claimed row past expiry until its retry window ends, and retries it there', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member());
    await store.issueMember(member({ invoice: 'unpaid' }));
    const claimedAt = new Date(T0 + HOUR - 1);
    expect(await store.claimMemberNotified('spark1m', claimedAt)).toBe(true);
    expect(await store.releaseMemberNotified('spark1m', claimedAt)).toBe(true);
    // Past expiry the unpaid row goes, the claimed one stays and is still claimable.
    expect(await store.pruneMember(new Date(T0 + HOUR))).toBe(1);
    expect(await store.listOpenMember(new Date(T0 + HOUR))).toEqual([]);
    const lastChance = new Date(T0 + HOUR + MEMBER_SPARK_PUSH_RETRY_MS - 1);
    expect(await store.listRetryMember(lastChance)).toHaveLength(1);
    expect(await store.pruneMember(lastChance)).toBe(0);
    const over = new Date(T0 + HOUR + MEMBER_SPARK_PUSH_RETRY_MS);
    expect(await store.listRetryMember(over)).toEqual([]);
    expect(await store.claimMemberNotified('spark1m', over)).toBe(false);
    expect(await store.pruneMember(over)).toBe(1);
  });

  it('never drops a claimed row at the cap', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member({ invoice: 'paid', createdAt: new Date(T0 - 1) }));
    expect(await store.claimMemberNotified('paid', new Date(T0))).toBe(true);
    expect(await store.releaseMemberNotified('paid', new Date(T0))).toBe(true);
    for (let i = 0; i < MEMBER_SPARK_INVOICE_CAP; i += 1) {
      await store.issueMember(
        member({ invoice: `m${String(i).padStart(2, '0')}`, createdAt: new Date(T0) }),
      );
    }
    expect(await store.listOpenMember(new Date(T0))).toHaveLength(MEMBER_SPARK_INVOICE_CAP);
    expect((await store.listRetryMember(new Date(T0))).map((row) => row.invoice)).toEqual(['paid']);
  });

  it('prunes member invoices that expired at or before now', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(member({ invoice: 'a', expiresAt: new Date(T0) }));
    await store.issueMember(member({ invoice: 'b', expiresAt: new Date(T0 + 1) }));
    expect(await store.pruneMember(new Date(T0))).toBe(1);
    expect((await store.listOpenMember(new Date(0))).map((row) => row.invoice)).toEqual(['b']);
  });
});

describe('migrateSparkInvoiceSchema', () => {
  it('runs every DDL statement in order', async () => {
    const sql = new MockSql();
    await migrateSparkInvoiceSchema(sql);
    expect(sql.executes.map((e) => e.text)).toEqual([...SPARK_INVOICE_SCHEMA_SQL]);
    expect(SPARK_INVOICE_SCHEMA_SQL[0]).toContain('CREATE TABLE IF NOT EXISTS spark_invoice');
    expect(SPARK_INVOICE_SCHEMA_SQL[2]).toContain(
      'CREATE TABLE IF NOT EXISTS member_spark_invoice',
    );
  });
});

describe('PostgresSparkInvoiceStore', () => {
  it('inserts with a conflict update and returns the stored invoice', async () => {
    const sql = new MockSql();
    sql.rows = [{ invoice: 'spark1stored' }];
    const store = new PostgresSparkInvoiceStore(sql);
    expect(await store.issue(issue())).toBe('spark1stored');
    expect(sql.executes[0]?.text).toContain('ON CONFLICT (payment_hash) DO UPDATE');
    expect(sql.executes[0]?.text).toContain("WHERE spark_invoice.status = 'open'");
    expect(sql.executes[0]?.params).toEqual([
      'a'.repeat(64),
      'spark1a',
      `02${'b'.repeat(64)}`,
      21,
      'lnbc21n1',
      '{}',
      new Date(T0).toISOString(),
    ]);
    expect(sql.queries[0]?.params).toEqual(['a'.repeat(64)]);
  });

  it('lists open rows and maps driver values', async () => {
    const sql = new MockSql();
    sql.rows = [
      {
        payment_hash: 'h1',
        invoice: 'i1',
        receiver_pubkey: 'p1',
        amount_sats: '21',
        bolt11: 'b1',
        zap_request: 'z1',
        created_at: new Date(T0),
        status: 'open',
        transfer_id: null,
        receipt_event_id: null,
      },
      {
        payment_hash: 'h2',
        invoice: 'i2',
        receiver_pubkey: 'p2',
        amount_sats: 5n,
        bolt11: 'b2',
        zap_request: 'z2',
        created_at: new Date(T0 + 1).toISOString(),
        status: 'open',
        transfer_id: null,
        receipt_event_id: null,
      },
    ];
    const store = new PostgresSparkInvoiceStore(sql);
    const rows = await store.listOpen(new Date(T0));
    expect(sql.queries[0]?.text).toContain("WHERE status = 'open' AND created_at >= $1");
    expect(sql.queries[0]?.params).toEqual([new Date(T0).toISOString()]);
    expect(rows).toEqual([
      {
        paymentHash: 'h1',
        invoice: 'i1',
        receiverPubkey: 'p1',
        amountSats: 21,
        bolt11: 'b1',
        zapRequest: 'z1',
        createdAt: new Date(T0),
        status: 'open',
        transferId: null,
        receiptEventId: null,
      },
      {
        paymentHash: 'h2',
        invoice: 'i2',
        receiverPubkey: 'p2',
        amountSats: 5,
        bolt11: 'b2',
        zapRequest: 'z2',
        createdAt: new Date(T0 + 1),
        status: 'open',
        transferId: null,
        receiptEventId: null,
      },
    ]);
  });

  it('settles only an open row', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    sql.rows = [{ payment_hash: 'h' }];
    expect(await store.markSettled('h', 'ff', 'e')).toBe(true);
    expect(sql.queries[0]?.text).toContain("WHERE payment_hash = $1 AND status = 'open'");
    expect(sql.queries[0]?.params).toEqual(['h', 'ff', 'e']);
    sql.rows = [];
    expect(await store.markSettled('h', null, 'e')).toBe(false);
  });

  const sqlRow = (paymentHash: string, createdAt: number) => ({
    payment_hash: paymentHash,
    invoice: `i-${paymentHash}`,
    receiver_pubkey: 'p1',
    amount_sats: '21',
    bolt11: 'b1',
    zap_request: 'z1',
    created_at: new Date(createdAt),
    status: 'open',
    transfer_id: null,
    receipt_event_id: null,
  });

  it('reads rows by payment hash through one bound array and runs nothing for an empty list', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    expect(await store.listByPaymentHashes([])).toEqual([]);
    expect(sql.queries).toEqual([]);
    sql.rows = [sqlRow('h1', T0)];
    expect(await store.listByPaymentHashes(['h1', 'h2'])).toMatchObject([
      { paymentHash: 'h1', invoice: 'i-h1', amountSats: 21, createdAt: new Date(T0) },
    ]);
    expect(sql.queries[0]?.text).toContain('WHERE payment_hash = ANY($1::text[])');
    expect(sql.queries[0]?.params).toEqual(['{"h1","h2"}']);
  });

  it('reads one page of older open rows and keeps those a stored transfer names', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    sql.rows = [
      { ...sqlRow('h1', T0 - 20), sent: true },
      { ...sqlRow('h2', T0 - 10), sent: false },
    ];
    const since = new Date(T0 - 30);
    const page = await store.listSentBefore(since, new Date(T0), null, 2);
    expect(page.rows.map((r) => r.paymentHash)).toEqual(['h1']);
    expect(page.next).toEqual({ createdAt: new Date(T0 - 10), paymentHash: 'h2' });
    expect(sql.queries[0]?.text).toContain("WHERE status = 'open' AND created_at < $1");
    expect(sql.queries[0]?.text).toContain(
      "wallet_transfer.direction = 'out' AND wallet_transfer.status IN ('pending', 'completed')",
    );
    expect(sql.queries[0]?.text).toContain(
      'lower(btrim(wallet_transfer.spark_invoice)) = lower(btrim(page.invoice))',
    );
    expect(sql.queries[0]?.params).toEqual([
      new Date(T0).toISOString(),
      since.toISOString(),
      '',
      2,
    ]);

    sql.rows = [];
    expect(await store.listSentBefore(since, new Date(T0), page.next, 2)).toEqual({
      rows: [],
      next: null,
    });
    expect(sql.queries[1]?.params).toEqual([
      new Date(T0).toISOString(),
      new Date(T0 - 10).toISOString(),
      'h2',
      2,
    ]);
  });

  it('reads the earliest creation time of the stored transfer', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    expect(await store.sentAt('h1')).toBeNull();
    expect(sql.queries[0]?.text).toContain('MIN(wallet_transfer.transfer_created_at)');
    expect(sql.queries[0]?.text).toContain(
      'lower(btrim(wallet_transfer.spark_invoice)) = lower(btrim(spark_invoice.invoice))',
    );
    expect(sql.queries[0]?.params).toEqual(['h1']);
    sql.rows = [{ sent_at: null }];
    expect(await store.sentAt('h1')).toBeNull();
    sql.rows = [{ sent_at: new Date(T0).toISOString() }];
    expect(await store.sentAt('h1')).toEqual(new Date(T0));
  });

  it('names the stored transfer only when there is exactly one', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    expect(await store.sentTransferId('h1')).toBeNull();
    expect(sql.queries[0]?.text).toContain('SELECT DISTINCT wallet_transfer.transfer_id');
    expect(sql.queries[0]?.text).toContain(
      "wallet_transfer.direction = 'out' AND wallet_transfer.status IN ('pending', 'completed')",
    );
    expect(sql.queries[0]?.params).toEqual(['h1']);
    sql.rows = [{ transfer_id: 't1' }];
    expect(await store.sentTransferId('h1')).toBe('t1');
    sql.rows = [{ transfer_id: 't1' }, { transfer_id: 't2' }];
    expect(await store.sentTransferId('h1')).toBeNull();
  });

  it('stores a member invoice and trims the account to the cap in one statement', async () => {
    const sql = new MockSql();
    await new PostgresSparkInvoiceStore(sql).issueMember(member());
    expect(sql.executes).toHaveLength(1);
    expect(sql.executes[0]?.text).toContain('ON CONFLICT (invoice) DO NOTHING');
    expect(sql.executes[0]?.text).toContain('DELETE FROM member_spark_invoice');
    expect(sql.executes[0]?.text).toContain(
      "WHERE account_id = $3 AND status = 'open' AND claimed_at IS NULL AND invoice <> $1",
    );
    expect(sql.executes[0]?.params).toEqual([
      'spark1m',
      'pay',
      ACCOUNT,
      `02${'c'.repeat(64)}`,
      21,
      new Date(T0).toISOString(),
      new Date(T0 + HOUR).toISOString(),
      MEMBER_SPARK_INVOICE_CAP - 1,
    ]);
  });

  it('lists open member invoices and maps driver values', async () => {
    const sql = new MockSql();
    sql.rows = [
      {
        invoice: 'i1',
        kind: 'pay',
        account_id: ACCOUNT,
        receiver_pubkey: 'p1',
        amount_sats: '21',
        created_at: new Date(T0),
        expires_at: new Date(T0 + HOUR).toISOString(),
        status: 'open',
        claimed_at: null,
      },
    ];
    const rows = await new PostgresSparkInvoiceStore(sql).listOpenMember(new Date(T0));
    expect(sql.queries[0]?.text).toContain(
      "WHERE status = 'open' AND claimed_at IS NULL AND expires_at > $1",
    );
    expect(sql.queries[0]?.params).toEqual([new Date(T0).toISOString()]);
    expect(rows).toEqual([
      { ...member({ invoice: 'i1', receiverPubkey: 'p1' }), status: 'open', claimedAt: null },
    ]);
  });

  it('lists member invoices due for a push retry and maps their claim time', async () => {
    const sql = new MockSql();
    const base = {
      kind: 'pay',
      account_id: ACCOUNT,
      receiver_pubkey: 'p1',
      amount_sats: 21,
      created_at: new Date(T0),
      expires_at: new Date(T0 + HOUR),
    };
    sql.rows = [
      { ...base, invoice: 'i1', status: 'open', claimed_at: new Date(T0 + 5) },
      { ...base, invoice: 'i2', status: 'notified', claimed_at: new Date(T0 + 6).toISOString() },
    ];
    const now = new Date(T0 + 2 * HOUR);
    const rows = await new PostgresSparkInvoiceStore(sql).listRetryMember(now);
    expect(sql.queries[0]?.text).toContain(
      "WHERE claimed_at IS NOT NULL AND expires_at > $1 AND (status = 'open' OR claimed_at <= $2)",
    );
    expect(sql.queries[0]?.params).toEqual([
      new Date(now.getTime() - MEMBER_SPARK_PUSH_RETRY_MS).toISOString(),
      new Date(now.getTime() - MEMBER_SPARK_CLAIM_LEASE_MS).toISOString(),
    ]);
    expect(rows.map((row) => [row.invoice, row.status, row.claimedAt])).toEqual([
      ['i1', 'open', new Date(T0 + 5)],
      ['i2', 'notified', new Date(T0 + 6)],
    ]);
  });

  it('claims an open, unexpired member invoice or one due for a retry, with a claim time', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    sql.rows = [{ invoice: 'i1' }];
    expect(await store.claimMemberNotified('i1', new Date(T0))).toBe(true);
    expect(sql.queries[0]?.text).toContain("SET status = 'notified', claimed_at = $2");
    expect(sql.queries[0]?.text).toContain("(status = 'open' AND expires_at > $2)");
    expect(sql.queries[0]?.text).toContain(
      "OR (claimed_at IS NOT NULL AND expires_at > $3 AND (status = 'open' OR claimed_at <= $4))",
    );
    expect(sql.queries[0]?.params).toEqual([
      'i1',
      new Date(T0).toISOString(),
      new Date(T0 - MEMBER_SPARK_PUSH_RETRY_MS).toISOString(),
      new Date(T0 - MEMBER_SPARK_CLAIM_LEASE_MS).toISOString(),
    ]);
    sql.rows = [];
    expect(await store.claimMemberNotified('i1', new Date(T0))).toBe(false);
  });

  it('releases only its own notified claim and keeps the claim time', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    sql.rows = [{ invoice: 'i1' }];
    expect(await store.releaseMemberNotified('i1', new Date(T0))).toBe(true);
    expect(sql.queries[0]?.text).toContain("SET status = 'open'\n");
    expect(sql.queries[0]?.text).toContain(
      "WHERE invoice = $1 AND status = 'notified' AND claimed_at = $2",
    );
    expect(sql.queries[0]?.params).toEqual(['i1', new Date(T0).toISOString()]);
    sql.rows = [];
    expect(await store.releaseMemberNotified('i1', new Date(T0))).toBe(false);
  });

  it('completes only its own notified claim by clearing the claim time', async () => {
    const sql = new MockSql();
    const store = new PostgresSparkInvoiceStore(sql);
    sql.rows = [{ invoice: 'i1' }];
    expect(await store.completeMemberNotified('i1', new Date(T0))).toBe(true);
    expect(sql.queries[0]?.text).toContain('SET claimed_at = NULL');
    expect(sql.queries[0]?.text).toContain(
      "WHERE invoice = $1 AND status = 'notified' AND claimed_at = $2",
    );
    expect(sql.queries[0]?.params).toEqual(['i1', new Date(T0).toISOString()]);
    sql.rows = [];
    expect(await store.completeMemberNotified('i1', new Date(T0))).toBe(false);
  });

  it('prunes expired member invoices, keeping claimed ones in their retry window, and counts them', async () => {
    const sql = new MockSql();
    sql.rows = [{ invoice: 'a' }, { invoice: 'b' }];
    expect(await new PostgresSparkInvoiceStore(sql).pruneMember(new Date(T0))).toBe(2);
    expect(sql.queries[0]?.text).toContain(
      'WHERE expires_at <= $1 AND (claimed_at IS NULL OR expires_at <= $2)',
    );
    // The rows the trigger keeps are left out, by the trigger's own condition.
    const [, kept] = /AND NOT \(([^]*)\)\nRETURNING/.exec(sql.queries[0]?.text ?? '') ?? [];
    expect(kept).toContain("interval '2 days'");
    expect(SPARK_INVOICE_SCHEMA_SQL.at(-1)).toContain(
      `IF ${kept?.replaceAll('member_spark_invoice.', 'OLD.')} THEN`,
    );
    expect(sql.queries[0]?.params).toEqual([
      new Date(T0).toISOString(),
      new Date(T0 - MEMBER_SPARK_PUSH_RETRY_MS).toISOString(),
    ]);
  });
});
