/**
 * The claim on a Spark transfer (`docs/shop-stablecoin-payment.md`, One
 * transfer, one debt): every place that credits an incoming Spark transfer
 * first binds its ID to the debt it pays, and a transfer that is bound to one
 * debt pays no other one.
 *
 * On Postgres the claim is a row of `spark_transfer_claim` with a unique
 * transfer ID. It is never deleted, so it holds after a restart, and the debt
 * that owns it may take it again, so an interrupted credit can be repeated. On
 * a memory boot it is one in-process map.
 *
 * The coordinator may report a Spark invoice as paid without naming the
 * transfer. Such a debt is claimed without an ID: a shop payment over the same
 * sats to the same wallet is refused then, and the other way round, because
 * both may be the same transfer.
 */

import type { MergeDb, MergeTx } from '@/lib/account-merge';
import type { SqlClient } from '@/lib/auth/sql';
import { logEvent } from '@/lib/log';

/** What a Spark transfer can pay. */
export type SparkDebt = 'shop_payment' | 'pos_charge' | 'zap' | 'member_invoice' | 'fond_payout';

/** One debt and the transfer that pays it. */
export interface SparkTransferUse {
  /** Kind of the debt. */
  debt: SparkDebt;
  /**
   * The debt: id of the shop payment, till charge, or Fond payout; payment
   * hash of the zap invoice; SHA-256 of the member invoice.
   */
  debtRef: string;
  /** Spark transfer ID in any spelling, or `null` when the coordinator named none. */
  transferId: string | null;
  /** Wallet key the sats went to, or `null` when the debt does not store it. */
  receiverPubkey: string | null;
  /** Received sats. */
  amountSats: number;
  /**
   * From when on (epoch ms) the other side of a claim without an ID can be
   * about the same transfer: for a shop payment the creation of its transfer,
   * for every other debt the first issue of its Spark invoice.
   */
  sinceMs: number;
  /** Clock in epoch milliseconds. */
  nowMs: number;
}

/**
 * Result of {@link SparkTransferClaims.claim}: `new`, `own` (this debt holds
 * it already), or `taken` with the debt that holds it.
 */
export type SparkClaimResult =
  { kind: 'new' } | { kind: 'own' } | { kind: 'taken'; debt: SparkDebt; debtRef: string };

/** The claims on Spark transfers. */
export interface SparkTransferClaims {
  /**
   * Bind a transfer to a debt. Call it before the debt is credited, and credit
   * nothing when it is `taken`.
   *
   * @param use - The debt and its transfer.
   * @returns Whether the debt holds the transfer.
   */
  claim(use: SparkTransferUse): Promise<SparkClaimResult>;
  /**
   * Record a debt that was not credited because its transfer is taken, once
   * per debt.
   *
   * @param use - The debt and its transfer.
   * @returns `true` only when this call recorded it.
   */
  refuse(use: SparkTransferUse): Promise<boolean>;
}

/** One claim as {@link decideClaim} reads it. */
interface ClaimRow {
  debt: SparkDebt;
  debtRef: string;
  transferId: string | null;
  receiverPubkey: string | null;
  amountSats: number;
  createdAtMs: number;
}

/**
 * First key of the two-key advisory lock a claim takes (the ASCII bytes
 * `SPTC`), beside the namespace of the payment hash claim.
 */
export const SPARK_CLAIM_LOCK_NAMESPACE = 1_397_773_379;

/** Idempotent DDL (matches `docs/schema/spark_transfer_claim.sql`). */
export const SPARK_TRANSFER_CLAIM_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS spark_transfer_claim (
  id               uuid PRIMARY KEY,
  transfer_id      uuid UNIQUE,
  debt             text NOT NULL CHECK (debt IN ('shop_payment', 'pos_charge', 'zap',
                     'member_invoice', 'fond_payout')),
  debt_ref         text NOT NULL,
  receiver_pubkey  text,
  amount_sats      bigint NOT NULL CHECK (amount_sats > 0),
  created_at       timestamptz NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS spark_transfer_claim_debt_idx
  ON spark_transfer_claim (debt, debt_ref)`,
  `CREATE INDEX IF NOT EXISTS spark_transfer_claim_amount_idx
  ON spark_transfer_claim (amount_sats, created_at)`,
  `CREATE TABLE IF NOT EXISTS spark_transfer_refusal (
  id               uuid PRIMARY KEY,
  transfer_id      uuid,
  debt             text NOT NULL CHECK (debt IN ('shop_payment', 'pos_charge', 'zap',
                     'member_invoice', 'fond_payout')),
  debt_ref         text NOT NULL,
  receiver_pubkey  text,
  amount_sats      bigint NOT NULL CHECK (amount_sats > 0),
  created_at       timestamptz NOT NULL,
  UNIQUE (debt, debt_ref)
)`,
];

/**
 * Apply {@link SPARK_TRANSFER_CLAIM_SCHEMA_SQL} in order. Idempotent. Runs
 * before `migrateDbChangeSchema`.
 *
 * @param sql - Parameter-bound SQL client.
 * @returns Resolves when every statement has executed.
 */
export async function migrateSparkTransferClaimSchema(sql: SqlClient): Promise<void> {
  for (const statement of SPARK_TRANSFER_CLAIM_SCHEMA_SQL) {
    await sql.execute(statement);
  }
}

/**
 * One spelling for a Spark transfer ID: the wallet side writes a UUID with
 * dashes, the coordinator answers the bare bytes.
 *
 * @param raw - Transfer ID as any source wrote it, or `null`.
 * @returns The lowercase UUID, or `null` when it is no transfer ID.
 */
export function sparkTransferUuid(raw: string | null): string | null {
  const digits = (raw ?? '').replaceAll('-', '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(digits)
    ? digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
    : null;
}

/**
 * Apply the claim rule to the stored claims.
 *
 * @param rows - Claims, at least every one that can matter for `use`.
 * @param use - The debt; its transfer ID is normalised.
 * @returns The result; `new` means the claim can be stored.
 */
function decideClaim(rows: readonly ClaimRow[], use: SparkTransferUse): SparkClaimResult {
  const taken = (row: ClaimRow): SparkClaimResult => ({
    kind: 'taken',
    debt: row.debt,
    debtRef: row.debtRef,
  });
  const isOwn = (row: ClaimRow): boolean => row.debt === use.debt && row.debtRef === use.debtRef;
  const holder = rows.find((row) =>
    use.transferId === null ? isOwn(row) : row.transferId === use.transferId,
  );
  if (holder !== undefined) {
    return isOwn(holder) ? { kind: 'own' } : taken(holder);
  }
  const maybeSame = rows.find(
    (row) =>
      row.amountSats === use.amountSats &&
      row.createdAtMs >= use.sinceMs &&
      (row.receiverPubkey === null ||
        use.receiverPubkey === null ||
        row.receiverPubkey === use.receiverPubkey) &&
      (use.debt === 'shop_payment'
        ? row.transferId === null
        : use.transferId === null && row.debt === 'shop_payment'),
  );
  return maybeSame === undefined ? { kind: 'new' } : taken(maybeSame);
}

/**
 * Record a debt that is not credited because its transfer is taken, and log
 * `spark.alert.transfer_claimed` when this call recorded it.
 *
 * @param claims - The claims.
 * @param use - The debt and its transfer.
 * @param holder - The debt that holds the transfer.
 * @returns Resolves when it is recorded.
 * @throws Propagates store failures.
 */
export async function refuseSparkTransfer(
  claims: SparkTransferClaims,
  use: SparkTransferUse,
  holder: { debt: SparkDebt; debtRef: string },
): Promise<void> {
  if (await claims.refuse(use)) {
    logEvent('spark.alert.transfer_claimed', {
      debt: use.debt,
      debtRef: use.debtRef,
      claimedBy: holder.debt,
      claimedByRef: holder.debtRef,
    });
  }
}

/**
 * Claim the transfer of a debt for a worker that credits it, and record the
 * debt ({@link refuseSparkTransfer}) when its transfer is taken.
 *
 * @param claims - The claims.
 * @param use - The debt and its transfer.
 * @returns `true` when the debt may be credited.
 * @throws Propagates store failures; the worker repeats.
 */
export async function holdSparkTransfer(
  claims: SparkTransferClaims,
  use: SparkTransferUse,
): Promise<boolean> {
  const result = await claims.claim(use);
  if (result.kind !== 'taken') {
    return true;
  }
  await refuseSparkTransfer(claims, use, result);
  return false;
}

/** Process-local {@link SparkTransferClaims} of a memory boot and of tests. */
export class InMemorySparkTransferClaims implements SparkTransferClaims {
  readonly #claims = new Set<ClaimRow>();
  readonly #refusals = new Map<string, SparkTransferUse>();

  /** The recorded refusals, oldest first. */
  get refusals(): SparkTransferUse[] {
    return [...this.#refusals.values()].map((use) => ({ ...use }));
  }

  /**
   * Claim in one synchronous step.
   *
   * @param use - The debt and its transfer.
   * @returns Whether the debt holds the transfer.
   */
  async claim(use: SparkTransferUse): Promise<SparkClaimResult> {
    return this.claimWithUndo(use).result;
  }

  /**
   * {@link claim} for a transaction that can still roll back.
   *
   * @param use - The debt and its transfer.
   * @returns The result, and what takes a `new` claim back.
   */
  claimWithUndo(use: SparkTransferUse): { result: SparkClaimResult; undo: () => void } {
    const normal = { ...use, transferId: sparkTransferUuid(use.transferId) };
    const result = decideClaim([...this.#claims], normal);
    const row: ClaimRow = {
      debt: normal.debt,
      debtRef: normal.debtRef,
      transferId: normal.transferId,
      receiverPubkey: normal.receiverPubkey,
      amountSats: normal.amountSats,
      createdAtMs: normal.nowMs,
    };
    if (result.kind === 'new') {
      this.#claims.add(row);
    }
    return { result, undo: () => void this.#claims.delete(row) };
  }

  /**
   * Record a refused debt once.
   *
   * @param use - The debt and its transfer.
   * @returns `true` only when this call recorded it.
   */
  async refuse(use: SparkTransferUse): Promise<boolean> {
    const key = `${use.debt}:${use.debtRef}`;
    if (this.#refusals.has(key)) {
      return false;
    }
    this.#refusals.set(key, { ...use, transferId: sparkTransferUuid(use.transferId) });
    return true;
  }
}

/** Raw `spark_transfer_claim` row as returned by the driver. */
interface ClaimSqlRow {
  debt: SparkDebt;
  debt_ref: string;
  transfer_id: string | null;
  receiver_pubkey: string | null;
  amount_sats: number | string | bigint;
  created_at: Date | string;
}

/** Columns of a claim read. */
const CLAIM_COLUMNS = 'debt, debt_ref, transfer_id, receiver_pubkey, amount_sats, created_at';

/** Map a driver row to {@link ClaimRow}. */
function mapClaim(row: ClaimSqlRow): ClaimRow {
  return {
    debt: row.debt,
    debtRef: row.debt_ref,
    transferId: row.transfer_id,
    receiverPubkey: row.receiver_pubkey,
    amountSats: Number(row.amount_sats),
    createdAtMs: new Date(row.created_at).getTime(),
  };
}

/** {@link SparkTransferClaims} on `spark_transfer_claim` and `spark_transfer_refusal`. */
export class PostgresSparkTransferClaims implements SparkTransferClaims {
  readonly #db: MergeDb;

  /**
   * @param db - Transaction port. A caller that already runs a transaction
   *   passes one whose `begin` runs the callback on that transaction
   *   ({@link PostgresSparkTransferClaims.within}).
   */
  constructor(db: MergeDb) {
    this.#db = db;
  }

  /**
   * The claims as part of a running transaction: they commit and roll back
   * with it. Lock order: every row lock of the caller first, the claim last.
   *
   * @param tx - The transaction connection.
   * @returns Claims on that connection.
   */
  static within(tx: MergeTx): PostgresSparkTransferClaims {
    return new PostgresSparkTransferClaims({ begin: (run) => run(tx) });
  }

  /**
   * One transaction: an advisory lock on the amount, so that a claim with and
   * one without a transfer ID see each other, then the read, then the insert.
   * The unique transfer ID decides between two claims of one transfer, also
   * when their amounts differ.
   *
   * @param use - The debt and its transfer.
   * @returns Whether the debt holds the transfer.
   * @throws Propagates SQL failures.
   */
  claim(use: SparkTransferUse): Promise<SparkClaimResult> {
    const normal = { ...use, transferId: sparkTransferUuid(use.transferId) };
    return this.#db.begin(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1, $2)', [
        SPARK_CLAIM_LOCK_NAMESPACE,
        normal.amountSats % 2 ** 31,
      ]);
      const read = async (): Promise<SparkClaimResult> => {
        const rows = await tx.query<ClaimSqlRow>(
          `SELECT ${CLAIM_COLUMNS} FROM spark_transfer_claim
WHERE transfer_id = $1::uuid OR (debt = $2 AND debt_ref = $3)
OR (amount_sats = $4 AND created_at >= $5 AND (transfer_id IS NULL OR debt = 'shop_payment'))
ORDER BY created_at, id`,
          [
            normal.transferId,
            normal.debt,
            normal.debtRef,
            normal.amountSats,
            new Date(normal.sinceMs).toISOString(),
          ],
        );
        return decideClaim(rows.map(mapClaim), normal);
      };
      const result = await read();
      if (result.kind !== 'new') {
        return result;
      }
      const stored = await tx.query<{ id: string }>(
        `INSERT INTO spark_transfer_claim (id, ${CLAIM_COLUMNS})
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (transfer_id) DO NOTHING
RETURNING id`,
        [
          crypto.randomUUID(),
          normal.debt,
          normal.debtRef,
          normal.transferId,
          normal.receiverPubkey,
          normal.amountSats,
          new Date(normal.nowMs).toISOString(),
        ],
      );
      return stored.length > 0 ? result : read();
    });
  }

  /**
   * `INSERT … ON CONFLICT DO NOTHING RETURNING id` into `spark_transfer_refusal`.
   *
   * @param use - The debt and its transfer.
   * @returns `true` only when this call recorded it.
   * @throws Propagates SQL failures.
   */
  refuse(use: SparkTransferUse): Promise<boolean> {
    return this.#db.begin(async (tx) => {
      const rows = await tx.query<{ id: string }>(
        `INSERT INTO spark_transfer_refusal (id, ${CLAIM_COLUMNS})
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (debt, debt_ref) DO NOTHING
RETURNING id`,
        [
          crypto.randomUUID(),
          use.debt,
          use.debtRef,
          sparkTransferUuid(use.transferId),
          use.receiverPubkey,
          use.amountSats,
          new Date(use.nowMs).toISOString(),
        ],
      );
      return rows.length > 0;
    });
  }
}
