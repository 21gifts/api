import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { MergeDb, MergeTx } from '@/lib/account-merge';
import type { SqlClient } from '@/lib/auth/sql';
import {
  InMemorySparkTransferClaims,
  PostgresSparkTransferClaims,
  SPARK_CLAIM_LOCK_NAMESPACE,
  SPARK_TRANSFER_CLAIM_SCHEMA_SQL,
  holdSparkTransfer,
  migrateSparkTransferClaimSchema,
  refuseSparkTransfer,
  sparkTransferUuid,
  type SparkTransferUse,
} from '@/lib/spark-transfer-claim';

const NOW = Date.parse('2026-10-14T12:00:00.000Z');
const HEX = '0190000000007000800000000000abcd';
const UUID = '01900000-0000-7000-8000-00000000abcd';
const WALLET = `02${'a'.repeat(64)}`;

/** A zap paid by the transfer. */
function use(over: Partial<SparkTransferUse> = {}): SparkTransferUse {
  return {
    debt: 'zap',
    debtRef: 'zap-1',
    transferId: HEX,
    receiverPubkey: WALLET,
    amountSats: 2100,
    sinceMs: NOW - 60_000,
    nowMs: NOW,
    ...over,
  };
}

const purchase = (over: Partial<SparkTransferUse> = {}): SparkTransferUse =>
  use({ debt: 'shop_payment', debtRef: 'purchase-1', transferId: UUID, ...over });

let warn: MockInstance;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
});

describe('sparkTransferUuid', () => {
  it('writes both spellings as one lowercase UUID and refuses anything else', () => {
    expect(sparkTransferUuid(HEX.toUpperCase())).toBe(UUID);
    expect(sparkTransferUuid(UUID.toUpperCase())).toBe(UUID);
    for (const raw of [null, '', 'abcd', `${HEX}0`, 'z'.repeat(32)]) {
      expect(sparkTransferUuid(raw)).toBeNull();
    }
  });
});

describe('InMemorySparkTransferClaims', () => {
  it('gives a transfer to one debt, which may take it again', async () => {
    const claims = new InMemorySparkTransferClaims();
    expect(await claims.claim(use())).toEqual({ kind: 'new' });
    expect(await claims.claim(use({ transferId: UUID }))).toEqual({ kind: 'own' });
    const taken = { kind: 'taken', debt: 'zap', debtRef: 'zap-1' };
    expect(await claims.claim(use({ debtRef: 'zap-2' }))).toEqual(taken);
    // The amount does not matter for the same transfer.
    expect(await claims.claim(purchase({ amountSats: 1 }))).toEqual(taken);
    expect(await claims.claim(purchase({ transferId: 'f'.repeat(32) }))).toEqual({ kind: 'new' });
  });

  it('keeps a purchase and a debt without a transfer ID over the same sats apart, in both orders', async () => {
    const unnamed = new InMemorySparkTransferClaims();
    expect(await unnamed.claim(use({ transferId: null }))).toEqual({ kind: 'new' });
    expect(await unnamed.claim(use({ transferId: null }))).toEqual({ kind: 'own' });
    expect(await unnamed.claim(purchase())).toEqual({
      kind: 'taken',
      debt: 'zap',
      debtRef: 'zap-1',
    });

    const bought = new InMemorySparkTransferClaims();
    await bought.claim(purchase());
    expect(await bought.claim(use({ transferId: null }))).toEqual({
      kind: 'taken',
      debt: 'shop_payment',
      debtRef: 'purchase-1',
    });
    // Two debts without an ID do not hold each other back.
    expect(await unnamed.claim(use({ transferId: null, debtRef: 'zap-2' }))).toEqual({
      kind: 'new',
    });
  });

  it('does not match an unnamed transfer over other sats, of another wallet, or from before', async () => {
    for (const other of [
      { amountSats: 2099 },
      { receiverPubkey: `03${'b'.repeat(64)}` },
      { nowMs: NOW - 120_000 },
    ]) {
      const claims = new InMemorySparkTransferClaims();
      await claims.claim(use({ transferId: null, ...other }));
      expect(await claims.claim(purchase())).toEqual({ kind: 'new' });
    }
    // A debt that stores no wallet may be of any wallet, on either side.
    for (const [first, second] of [
      [use({ transferId: null, receiverPubkey: null }), purchase()],
      [use({ transferId: null }), purchase({ receiverPubkey: null })],
    ] as const) {
      const claims = new InMemorySparkTransferClaims();
      await claims.claim(first);
      expect(await claims.claim(second)).toMatchObject({ kind: 'taken' });
    }
  });

  it('takes back only a new claim', () => {
    const claims = new InMemorySparkTransferClaims();
    const first = claims.claimWithUndo(use());
    claims.claimWithUndo(use()).undo();
    expect(claims.claimWithUndo(use()).result).toEqual({ kind: 'own' });
    first.undo();
    expect(claims.claimWithUndo(purchase()).result).toEqual({ kind: 'new' });
  });
});

describe('holdSparkTransfer', () => {
  it('holds a free transfer and records a debt whose transfer is taken once', async () => {
    const claims = new InMemorySparkTransferClaims();
    expect(await holdSparkTransfer(claims, purchase())).toBe(true);
    expect(await holdSparkTransfer(claims, purchase())).toBe(true);
    expect(await holdSparkTransfer(claims, use())).toBe(false);
    expect(await holdSparkTransfer(claims, use())).toBe(false);
    expect(claims.refusals).toEqual([use({ transferId: UUID })]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'spark.alert.transfer_claimed',
      debt: 'zap',
      debtRef: 'zap-1',
      claimedBy: 'shop_payment',
      claimedByRef: 'purchase-1',
    });
  });
});

describe('migrateSparkTransferClaimSchema', () => {
  it('runs every statement in order', async () => {
    const executed: string[] = [];
    const sql: SqlClient = {
      query: () => Promise.reject(new Error('no query expected')),
      execute: async (text) => void executed.push(text),
    };
    await migrateSparkTransferClaimSchema(sql);
    expect(executed).toEqual([...SPARK_TRANSFER_CLAIM_SCHEMA_SQL]);
  });
});

describe('PostgresSparkTransferClaims', () => {
  /** A transaction whose answers come one after the other. */
  function database(...answers: unknown[][]): {
    db: MergeDb;
    calls: { text: string; params: readonly unknown[] }[];
  } {
    const calls: { text: string; params: readonly unknown[] }[] = [];
    const tx: MergeTx = {
      query: async <T>(text: string, params: readonly unknown[] = []): Promise<T[]> => {
        calls.push({ text, params });
        return (answers.shift() ?? []) as T[];
      },
    };
    return { db: { begin: (run) => run(tx) }, calls };
  }

  const held = {
    debt: 'shop_payment',
    debt_ref: 'purchase-1',
    transfer_id: UUID,
    receiver_pubkey: WALLET,
    amount_sats: '2100',
    created_at: new Date(NOW),
  };

  it('locks the amount, reads, and stores a new claim', async () => {
    const { db, calls } = database([], [], [{ id: 'x' }]);
    expect(await new PostgresSparkTransferClaims(db).claim(use())).toEqual({ kind: 'new' });
    expect(calls[0]).toEqual({
      text: 'SELECT pg_advisory_xact_lock($1, $2)',
      params: [SPARK_CLAIM_LOCK_NAMESPACE, 2100],
    });
    expect(calls[1]?.params).toEqual([
      UUID,
      'zap',
      'zap-1',
      2100,
      new Date(NOW - 60_000).toISOString(),
    ]);
    expect(calls[2]?.text).toContain('ON CONFLICT (transfer_id) DO NOTHING');
    expect(calls[2]?.params.slice(1)).toEqual([
      'zap',
      'zap-1',
      UUID,
      WALLET,
      2100,
      new Date(NOW).toISOString(),
    ]);
  });

  it('stores nothing for a held transfer', async () => {
    const { db, calls } = database([], [held]);
    expect(await new PostgresSparkTransferClaims(db).claim(use())).toEqual({
      kind: 'taken',
      debt: 'shop_payment',
      debtRef: 'purchase-1',
    });
    expect(calls).toHaveLength(2);
  });

  it('reads again when another container stored the transfer first', async () => {
    const { db, calls } = database([], [], [], [held]);
    expect(
      await PostgresSparkTransferClaims.within({ query: txOf(db) }).claim(use()),
    ).toMatchObject({ kind: 'taken', debtRef: 'purchase-1' });
    expect(calls).toHaveLength(4);
  });

  it('records a refused debt once', async () => {
    const { db, calls } = database([{ id: 'x' }], []);
    const claims = new PostgresSparkTransferClaims(db);
    const holder = { debt: 'shop_payment', debtRef: 'purchase-1' } as const;
    await refuseSparkTransfer(claims, use(), holder);
    await refuseSparkTransfer(claims, use(), holder);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(calls[0]?.text).toContain('INSERT INTO spark_transfer_refusal');
    expect(calls[0]?.params.slice(1, 4)).toEqual(['zap', 'zap-1', UUID]);
  });

  /** The query of the transaction a database port runs. */
  function txOf(db: MergeDb): MergeTx['query'] {
    return (text, params) => db.begin((tx) => tx.query(text, params));
  }
});
