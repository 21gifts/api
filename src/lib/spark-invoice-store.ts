/**
 * Persistence for issued Spark invoices (table `spark_invoice`).
 *
 * One row per zap invoice payment hash. The Spark invoice worker reads the
 * open rows, and marks a row settled once the operators report the transfer
 * finalized and the zap receipt was ingested.
 *
 * Member Spark invoices from `POST /pay/:username/invoice` live in
 * `member_spark_invoice`: they have no zap invoice, so the worker turns a
 * finalized one into a payment push instead of a receipt.
 */

import type { SqlClient } from '@/lib/auth/sql';
import { postgresTextArrayLiteral } from '@/lib/postgres-text-array';

/** One issued Spark invoice. */
export interface SparkInvoiceRow {
  /** Payment hash of the zap invoice (64 lower-case hex); primary key. */
  paymentHash: string;
  /** The `spark1…` invoice string. */
  invoice: string;
  /** Receiver's wallet identity public key (66 lower-case hex). */
  receiverPubkey: string;
  /** Amount in whole sats. */
  amountSats: number;
  /** The zap BOLT11 the Spark invoice stands in for. */
  bolt11: string;
  /** Exact zap request string sent to the LNURL server. */
  zapRequest: string;
  /** When the Spark invoice was issued, or last handed out again while open. */
  createdAt: Date;
  /** `open` until the receipt was ingested, then `settled`. */
  status: 'open' | 'settled';
  /** Spark transfer id (hex) once settled, else `null`. */
  transferId: string | null;
  /** Id of the kind 9735 receipt built for the transfer, else `null`. */
  receiptEventId: string | null;
}

/** Fields the caller sets when issuing; the store sets status `open` and nulls. */
export type SparkInvoiceIssue = Omit<SparkInvoiceRow, 'status' | 'transferId' | 'receiptEventId'>;

/** Position of one `spark_invoice` row in the order `created_at`, `payment_hash`. */
export interface SparkInvoiceCursor {
  /** `created_at` of the row. */
  createdAt: Date;
  /** `payment_hash` of the row. */
  paymentHash: string;
}

/** One page of {@link SparkInvoiceStore.listSentBefore}. */
export interface SentSparkInvoicePage {
  /** Open rows of the page whose Spark invoice a stored transfer of the payer names. */
  rows: SparkInvoiceRow[];
  /** Last open row the page read, or `null` when no open row is left after the page. */
  next: SparkInvoiceCursor | null;
}

/** Open member Spark invoices kept per receiving account; older ones are dropped. */
export const MEMBER_SPARK_INVOICE_CAP = 20;

/**
 * How long a push claim on a member invoice holds. A claim whose push call
 * never returned (or whose hand-back failed) can be claimed again after it.
 */
export const MEMBER_SPARK_CLAIM_LEASE_MS = 60_000;

/**
 * How long after `expiresAt` a member invoice whose payment was confirmed
 * finalized is kept and its push retried while the push has not succeeded.
 */
export const MEMBER_SPARK_PUSH_RETRY_MS = 60 * 60_000;

/** One member Spark invoice handed out by `POST /pay/:username/invoice`. */
export interface MemberSparkInvoiceRow {
  /** The `spark1…` invoice string; primary key. */
  invoice: string;
  /** What the invoice pays; `pay` for a member payment. */
  kind: 'pay';
  /** Receiving account id. */
  accountId: string;
  /** Receiver's verified wallet identity public key (66 lower-case hex). */
  receiverPubkey: string;
  /** Amount in whole sats. */
  amountSats: number;
  /** When the invoice was handed out. */
  createdAt: Date;
  /**
   * End of the watch window: the worker stops polling the row after it and
   * deletes it, unless its payment was confirmed finalized and its push has not
   * succeeded (then it is kept up to {@link MEMBER_SPARK_PUSH_RETRY_MS} longer).
   */
  expiresAt: Date;
  /**
   * `notified` while the worker holds a push claim on the row and once the push
   * call returned, whether or not that queued a push (for example no device or
   * notifications off); `open` otherwise, also after a failed push call.
   */
  status: 'open' | 'notified';
  /**
   * When the worker last claimed the row for its push, after the coordinator
   * reported the transfer finalized; `null` before that and again once the
   * push call returned. A row with a claim time is retried without asking the
   * coordinator again: at once when `open`, after
   * {@link MEMBER_SPARK_CLAIM_LEASE_MS} when still `notified`.
   */
  claimedAt: Date | null;
}

/** Fields the caller sets when storing a member invoice; the store sets status `open` and no claim. */
export type MemberSparkInvoiceIssue = Omit<MemberSparkInvoiceRow, 'status' | 'claimedAt'>;

/** Persistence port for issued Spark invoices. */
export interface SparkInvoiceStore {
  /**
   * Store a new Spark invoice unless one exists for the payment hash. An
   * existing open row keeps its invoice string and moves `createdAt` forward
   * to `row.createdAt`, so an invoice handed out again is watched for another
   * full window.
   *
   * @param row - New invoice.
   * @returns The stored invoice string for that payment hash (the existing one when present).
   */
  issue(row: SparkInvoiceIssue): Promise<string>;
  /**
   * Open rows issued at or after `since`, oldest first.
   *
   * @param since - Window start.
   * @returns Open rows, oldest first.
   */
  listOpen(since: Date): Promise<SparkInvoiceRow[]>;
  /**
   * The rows of the given payment hashes, open and settled, in no fixed order.
   *
   * @param paymentHashes - Payment hashes of zap invoices.
   * @returns One row per hash that has a Spark invoice.
   */
  listByPaymentHashes(paymentHashes: readonly string[]): Promise<SparkInvoiceRow[]>;
  /**
   * Read the next `limit` open rows issued at or after `since` and before
   * `before`, oldest first, and return those the payer has sent a Spark
   * transfer for: an outgoing `wallet_transfer` row of the invoice's payer
   * account that names the `spark1…` string (compared trimmed and in lower
   * case) and is `completed` or `pending` (a transfer stays `pending` until the
   * receiver claims it). It is only a reason to ask the coordinator again;
   * `finalized` stays the proof of payment.
   *
   * @param since - Start of the pass; older rows are never read.
   * @param before - Rows issued at or after this time are left out.
   * @param after - Position of the last row already read, or `null` to start at `since`.
   * @param limit - Most open rows one call reads.
   * @returns The sent rows and the position to continue from.
   */
  listSentBefore(
    since: Date,
    before: Date,
    after: SparkInvoiceCursor | null,
    limit: number,
  ): Promise<SentSparkInvoicePage>;
  /**
   * When the payer's stored outgoing Spark transfer for one row was created.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @returns The earliest creation time, or `null` when no such transfer is stored.
   */
  sentAt(paymentHash: string): Promise<Date | null>;
  /**
   * The ID of the payer's stored outgoing Spark transfer for one row, as the
   * operators reported it (`completed` or `pending`).
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @returns The transfer ID, or `null` when none or more than one is stored.
   */
  sentTransferId(paymentHash: string): Promise<string | null>;
  /**
   * Mark an open row settled with its transfer id and receipt id.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @param transferId - Spark transfer id (hex), or `null` when the operators did not report one.
   * @param receiptEventId - Id of the zap receipt built for the transfer.
   * @returns `true` only when this call changed the row from `open`.
   */
  markSettled(
    paymentHash: string,
    transferId: string | null,
    receiptEventId: string,
  ): Promise<boolean>;
  /**
   * Store a member Spark invoice and keep it plus that account's newest
   * other open, unclaimed member invoices, {@link MEMBER_SPARK_INVOICE_CAP}
   * such rows in all; older ones are deleted. A row with a claim time (its
   * payment was confirmed finalized) is never trimmed. Concurrent calls for one
   * account can briefly leave more open rows; the next call trims back.
   *
   * @param row - New member invoice.
   * @returns Resolves when stored.
   */
  issueMember(row: MemberSparkInvoiceIssue): Promise<void>;
  /**
   * Open member invoices never claimed (`claimedAt` null) that expire after
   * `now`, oldest first: the rows to ask the coordinator about.
   *
   * @param now - Current time.
   * @returns Open unclaimed rows, oldest first.
   */
  listOpenMember(now: Date): Promise<MemberSparkInvoiceRow[]>;
  /**
   * Member invoices whose payment was confirmed finalized and whose push is
   * due again, oldest first: a claim time is set, `expiresAt` plus
   * {@link MEMBER_SPARK_PUSH_RETRY_MS} is after `now`, and the row is `open`
   * (its push call failed) or its claim is at least
   * {@link MEMBER_SPARK_CLAIM_LEASE_MS} old (the push call never returned or
   * the hand-back failed).
   *
   * @param now - Current time.
   * @returns Rows to claim again without asking the coordinator, oldest first.
   */
  listRetryMember(now: Date): Promise<MemberSparkInvoiceRow[]>;
  /**
   * Claim a member invoice for its push, in one conditional write: set it to
   * `notified` with claim time `now` while it still exists and either is
   * `open` and expires after `now`, or is due again as
   * {@link SparkInvoiceStore.listRetryMember} describes.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param now - Current time; stored as the claim time.
   * @returns `true` only when this call claimed the row; `false` when it was
   *   deleted (pruned, or dropped at the cap), is `notified` under a live claim
   *   or after its push, has expired unclaimed, or is past its retry window.
   */
  claimMemberNotified(invoice: string, now: Date): Promise<boolean>;
  /**
   * Hand a claim back after a failed push call: change the row from
   * `notified` to `open` while it still carries the claim time `claimedAt`.
   * The claim time stays, so the next tick retries the push without asking the
   * coordinator and a prune keeps the row until its retry window ends.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param claimedAt - The claim time this worker stored.
   * @returns `true` only when this call changed the row.
   */
  releaseMemberNotified(invoice: string, claimedAt: Date): Promise<boolean>;
  /**
   * Finish a claim after the push call returned: clear the claim time of a
   * `notified` row that still carries `claimedAt`, so it is never retried and
   * a prune deletes it once `expiresAt` has passed.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param claimedAt - The claim time this worker stored.
   * @returns `true` only when this call changed the row.
   */
  completeMemberNotified(invoice: string, claimedAt: Date): Promise<boolean>;
  /**
   * Delete member invoices that expired at or before `now`, except a row with
   * a claim time (payment confirmed finalized, push not finished) while
   * `expiresAt` plus {@link MEMBER_SPARK_PUSH_RETRY_MS} is after `now`.
   *
   * @param now - Current time.
   * @returns How many rows were deleted.
   */
  pruneMember(now: Date): Promise<number>;
}

/** Advisory lock of the trigger migration (the ASCII bytes `MSIK`), so concurrent boots take turns. */
const MEMBER_SPARK_KEEP_MIGRATION_LOCK = 1_297_303_883;

/**
 * The SQL condition of a paid member invoice that is kept for two days after
 * its expiry. The trigger and the prune share it, so the prune never touches a
 * row the trigger would keep.
 *
 * @param row - The row in the statement: `OLD`, or the table's name.
 * @returns The condition.
 */
function keptMemberRowSql(row: string): string {
  return `(${row}.status = 'notified' OR ${row}.claimed_at IS NOT NULL)
AND ${row}.expires_at > now() - interval '2 days'`;
}

/**
 * Idempotent DDL for `spark_invoice` and `member_spark_invoice` (matches
 * `docs/schema/spark_invoice.sql`). The trigger keeps a paid member invoice
 * for two days after its expiry, whichever version of the api prunes: a shop
 * proof of the same transfer can come until a day after its window, and the
 * row is what the coordinator is asked about (`shop-spark-debts.ts`).
 */
export const SPARK_INVOICE_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS spark_invoice (
  payment_hash text PRIMARY KEY,
  invoice text NOT NULL UNIQUE,
  receiver_pubkey text NOT NULL,
  amount_sats bigint NOT NULL CHECK (amount_sats > 0),
  bolt11 text NOT NULL,
  zap_request text NOT NULL,
  created_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'settled')),
  transfer_id text,
  receipt_event_id text
)`,
  `CREATE INDEX IF NOT EXISTS spark_invoice_open_created_idx
  ON spark_invoice (created_at) WHERE status = 'open'`,
  `CREATE TABLE IF NOT EXISTS member_spark_invoice (
  invoice text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('pay')),
  account_id uuid NOT NULL,
  receiver_pubkey text NOT NULL,
  amount_sats bigint NOT NULL CHECK (amount_sats > 0),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'notified'))
)`,
  `ALTER TABLE member_spark_invoice ADD COLUMN IF NOT EXISTS claimed_at timestamptz`,
  `CREATE INDEX IF NOT EXISTS member_spark_invoice_account_open_idx
  ON member_spark_invoice (account_id, created_at) WHERE status = 'open'`,
  `CREATE INDEX IF NOT EXISTS member_spark_invoice_expires_idx
  ON member_spark_invoice (expires_at)`,
  `CREATE INDEX IF NOT EXISTS spark_invoice_receiver_amount_idx
  ON spark_invoice (receiver_pubkey, amount_sats, created_at)`,
  `CREATE INDEX IF NOT EXISTS member_spark_invoice_receiver_amount_idx
  ON member_spark_invoice (receiver_pubkey, amount_sats)`,
  `DO $member_spark_invoice$
BEGIN
  PERFORM pg_advisory_xact_lock(${String(MEMBER_SPARK_KEEP_MIGRATION_LOCK)});
  CREATE OR REPLACE FUNCTION keep_paid_member_spark_invoice() RETURNS trigger AS $$
  BEGIN
    IF ${keptMemberRowSql('OLD')} THEN
      RETURN NULL;
    END IF;
    RETURN OLD;
  END
  $$ LANGUAGE plpgsql;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'member_spark_invoice'::regclass
      AND tgname = 'trg_keep_paid_member_spark_invoice'
  ) THEN
    CREATE TRIGGER trg_keep_paid_member_spark_invoice BEFORE DELETE ON member_spark_invoice
      FOR EACH ROW EXECUTE FUNCTION keep_paid_member_spark_invoice();
  END IF;
END;
$member_spark_invoice$`,
];

/**
 * Apply {@link SPARK_INVOICE_SCHEMA_SQL} in order. Idempotent.
 *
 * @param sql - Parameter-bound SQL client.
 * @returns Resolves when every statement has executed.
 * @throws Propagates SQL failures.
 */
export async function migrateSparkInvoiceSchema(sql: SqlClient): Promise<void> {
  for (const statement of SPARK_INVOICE_SCHEMA_SQL) {
    await sql.execute(statement);
  }
}

/** Caller-owned copy of a row. */
function copyRow(row: SparkInvoiceRow): SparkInvoiceRow {
  return { ...row, createdAt: new Date(row.createdAt.getTime()) };
}

/** Caller-owned copy of a member row. */
function copyMemberRow(row: MemberSparkInvoiceRow): MemberSparkInvoiceRow {
  return {
    ...row,
    createdAt: new Date(row.createdAt.getTime()),
    expiresAt: new Date(row.expiresAt.getTime()),
    claimedAt: row.claimedAt === null ? null : new Date(row.claimedAt.getTime()),
  };
}

/** A claimed member row whose push is due again at `now` (see `listRetryMember`). */
function memberPushDue(row: MemberSparkInvoiceRow, now: number): boolean {
  return (
    row.claimedAt !== null &&
    row.expiresAt.getTime() + MEMBER_SPARK_PUSH_RETRY_MS > now &&
    (row.status === 'open' || row.claimedAt.getTime() + MEMBER_SPARK_CLAIM_LEASE_MS <= now)
  );
}

/** Oldest first, ties by invoice string. */
function byCreatedAt(a: MemberSparkInvoiceRow, b: MemberSparkInvoiceRow): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || a.invoice.localeCompare(b.invoice);
}

/** Order of `created_at`, `payment_hash`. */
function comparePosition(a: SparkInvoiceCursor, b: SparkInvoiceCursor): number {
  return (
    a.createdAt.getTime() - b.createdAt.getTime() || a.paymentHash.localeCompare(b.paymentHash)
  );
}

/** Position to continue from after a page of `limit` rows; `null` when the page was not full. */
function nextPosition(
  page: readonly SparkInvoiceCursor[],
  limit: number,
): SparkInvoiceCursor | null {
  const last = page.at(-1);
  return last === undefined || page.length < limit
    ? null
    : { createdAt: last.createdAt, paymentHash: last.paymentHash };
}

/** A `spark1…` string as the stores compare it: trimmed, in lower case (`lower(btrim(…))`). */
function normalizedInvoice(invoice: string): string {
  return invoice.trim().toLowerCase();
}

/** Process-local {@link SparkInvoiceStore}; starts empty. */
export class InMemorySparkInvoiceStore implements SparkInvoiceStore {
  readonly #rows = new Map<string, SparkInvoiceRow>();
  readonly #members = new Map<string, MemberSparkInvoiceRow>();
  readonly #sent: ReadonlyMap<string, Date | null>;
  readonly #sentIds: ReadonlyMap<string, string>;

  /**
   * @param sent - Creation time (or `null` when unknown) of the payer's
   *   outgoing Spark transfer by `spark1…` invoice string. Postgres reads it
   *   from `wallet_transfer`; the process-local store has none by default.
   * @param sentIds - ID of that transfer by the same invoice string.
   */
  constructor(
    sent: ReadonlyMap<string, Date | null> = new Map(),
    sentIds: ReadonlyMap<string, string> = new Map(),
  ) {
    this.#sent = new Map([...sent].map(([invoice, at]) => [normalizedInvoice(invoice), at]));
    this.#sentIds = new Map([...sentIds].map(([invoice, id]) => [normalizedInvoice(invoice), id]));
  }

  /**
   * Store a new invoice, or return the existing one for that payment hash and
   * move an open row's `createdAt` forward when `row.createdAt` is newer.
   *
   * @param row - New invoice.
   * @returns The stored invoice string for that payment hash.
   */
  async issue(row: SparkInvoiceIssue): Promise<string> {
    const existing = this.#rows.get(row.paymentHash);
    if (existing !== undefined) {
      if (existing.status === 'open' && row.createdAt > existing.createdAt) {
        this.#rows.set(row.paymentHash, { ...existing, createdAt: new Date(row.createdAt) });
      }
      return existing.invoice;
    }
    this.#rows.set(
      row.paymentHash,
      copyRow({ ...row, status: 'open', transferId: null, receiptEventId: null }),
    );
    return row.invoice;
  }

  /**
   * Open rows issued at or after `since`, oldest first.
   *
   * @param since - Window start.
   * @returns Copies of the matching rows.
   */
  async listOpen(since: Date): Promise<SparkInvoiceRow[]> {
    return [...this.#rows.values()]
      .filter((row) => row.status === 'open' && row.createdAt.getTime() >= since.getTime())
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(copyRow);
  }

  /**
   * The rows of the given payment hashes, open and settled.
   *
   * @param paymentHashes - Payment hashes of zap invoices.
   * @returns Copies of the matching rows.
   */
  async listByPaymentHashes(paymentHashes: readonly string[]): Promise<SparkInvoiceRow[]> {
    const wanted = new Set(paymentHashes);
    return [...this.#rows.values()].filter((row) => wanted.has(row.paymentHash)).map(copyRow);
  }

  /**
   * The next `limit` open rows issued at or after `since` and before `before`,
   * reduced to those with a sent transfer.
   *
   * @param since - Start of the pass.
   * @param before - Rows issued at or after this time are left out.
   * @param after - Position of the last row already read, or `null`.
   * @param limit - Most open rows one call reads.
   * @returns Copies of the sent rows and the position to continue from.
   */
  async listSentBefore(
    since: Date,
    before: Date,
    after: SparkInvoiceCursor | null,
    limit: number,
  ): Promise<SentSparkInvoicePage> {
    const start = after ?? { createdAt: since, paymentHash: '' };
    const page = [...this.#rows.values()]
      .filter(
        (row) =>
          row.status === 'open' &&
          row.createdAt.getTime() < before.getTime() &&
          comparePosition(row, start) > 0,
      )
      .sort(comparePosition)
      .slice(0, limit)
      .map(copyRow);
    return {
      rows: page.filter((row) => this.#sent.has(normalizedInvoice(row.invoice))),
      next: nextPosition(page, limit),
    };
  }

  /**
   * Creation time of the sent transfer of one row.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @returns The time, or `null` when no transfer or no time is known.
   */
  async sentAt(paymentHash: string): Promise<Date | null> {
    return this.#sent.get(normalizedInvoice(this.#rows.get(paymentHash)?.invoice ?? '')) ?? null;
  }

  /**
   * ID of the sent transfer of one row.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @returns The transfer ID, or `null` when none is known.
   */
  async sentTransferId(paymentHash: string): Promise<string | null> {
    return this.#sentIds.get(normalizedInvoice(this.#rows.get(paymentHash)?.invoice ?? '')) ?? null;
  }

  /**
   * Mark an open row settled with its transfer id and receipt id.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @param transferId - Spark transfer id (hex), or `null`.
   * @param receiptEventId - Id of the zap receipt built for the transfer.
   * @returns `true` only when this call changed the row from `open`.
   */
  async markSettled(
    paymentHash: string,
    transferId: string | null,
    receiptEventId: string,
  ): Promise<boolean> {
    const row = this.#rows.get(paymentHash);
    if (row === undefined || row.status !== 'open') {
      return false;
    }
    this.#rows.set(paymentHash, { ...row, status: 'settled', transferId, receiptEventId });
    return true;
  }

  /**
   * Store a member invoice (an existing invoice string is kept), then keep
   * it plus that account's newest other open, unclaimed member invoices,
   * {@link MEMBER_SPARK_INVOICE_CAP} such rows in all.
   *
   * @param row - New member invoice.
   * @returns Resolves when stored.
   */
  async issueMember(row: MemberSparkInvoiceIssue): Promise<void> {
    if (!this.#members.has(row.invoice)) {
      this.#members.set(row.invoice, copyMemberRow({ ...row, status: 'open', claimedAt: null }));
    }
    const others = [...this.#members.values()]
      .filter(
        (member) =>
          member.accountId === row.accountId &&
          member.status === 'open' &&
          member.claimedAt === null &&
          member.invoice !== row.invoice,
      )
      .sort(byCreatedAt);
    for (const dropped of others.slice(
      0,
      Math.max(0, others.length - (MEMBER_SPARK_INVOICE_CAP - 1)),
    )) {
      this.#members.delete(dropped.invoice);
    }
  }

  /**
   * Open, never claimed member invoices that expire after `now`, oldest first.
   *
   * @param now - Current time.
   * @returns Copies of the matching rows.
   */
  async listOpenMember(now: Date): Promise<MemberSparkInvoiceRow[]> {
    return [...this.#members.values()]
      .filter(
        (row) =>
          row.status === 'open' &&
          row.claimedAt === null &&
          row.expiresAt.getTime() > now.getTime(),
      )
      .sort(byCreatedAt)
      .map(copyMemberRow);
  }

  /**
   * Claimed member invoices whose push is due again at `now`, oldest first.
   *
   * @param now - Current time.
   * @returns Copies of the matching rows.
   */
  async listRetryMember(now: Date): Promise<MemberSparkInvoiceRow[]> {
    return [...this.#members.values()]
      .filter((row) => memberPushDue(row, now.getTime()))
      .sort(byCreatedAt)
      .map(copyMemberRow);
  }

  /**
   * Claim an open member invoice that expires after `now`, or one whose push
   * is due again, with claim time `now`.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param now - Current time.
   * @returns `true` only when this call claimed the row.
   */
  async claimMemberNotified(invoice: string, now: Date): Promise<boolean> {
    const row = this.#members.get(invoice);
    if (row === undefined) {
      return false;
    }
    const fresh = row.status === 'open' && row.expiresAt.getTime() > now.getTime();
    if (!fresh && !memberPushDue(row, now.getTime())) {
      return false;
    }
    this.#members.set(invoice, { ...row, status: 'notified', claimedAt: new Date(now.getTime()) });
    return true;
  }

  /**
   * Hand this worker's claim back to `open`, keeping the claim time.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param claimedAt - The claim time this worker stored.
   * @returns `true` only when this call changed the row.
   */
  async releaseMemberNotified(invoice: string, claimedAt: Date): Promise<boolean> {
    const row = this.#members.get(invoice);
    if (
      row === undefined ||
      row.status !== 'notified' ||
      row.claimedAt?.getTime() !== claimedAt.getTime()
    ) {
      return false;
    }
    this.#members.set(invoice, { ...row, status: 'open' });
    return true;
  }

  /**
   * Clear the claim time of a `notified` row that still carries this
   * worker's claim.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param claimedAt - The claim time this worker stored.
   * @returns `true` only when this call changed the row.
   */
  async completeMemberNotified(invoice: string, claimedAt: Date): Promise<boolean> {
    const row = this.#members.get(invoice);
    if (
      row === undefined ||
      row.status !== 'notified' ||
      row.claimedAt?.getTime() !== claimedAt.getTime()
    ) {
      return false;
    }
    this.#members.set(invoice, { ...row, claimedAt: null });
    return true;
  }

  /**
   * Delete member invoices that expired at or before `now`, keeping claimed
   * rows until their retry window ends.
   *
   * @param now - Current time.
   * @returns How many rows were deleted.
   */
  async pruneMember(now: Date): Promise<number> {
    let deleted = 0;
    for (const row of [...this.#members.values()]) {
      const expired = row.expiresAt.getTime() <= now.getTime();
      const retryOver = row.expiresAt.getTime() + MEMBER_SPARK_PUSH_RETRY_MS <= now.getTime();
      if (expired && (row.claimedAt === null || retryOver)) {
        this.#members.delete(row.invoice);
        deleted += 1;
      }
    }
    return deleted;
  }
}

/** Raw `spark_invoice` row as returned by the driver. */
interface SparkInvoiceSqlRow {
  payment_hash: string;
  invoice: string;
  receiver_pubkey: string;
  amount_sats: number | string | bigint;
  bolt11: string;
  zap_request: string;
  created_at: Date | string;
  status: 'open' | 'settled';
  transfer_id: string | null;
  receipt_event_id: string | null;
}

/** Map a driver row to {@link SparkInvoiceRow}. */
function mapRow(row: SparkInvoiceSqlRow): SparkInvoiceRow {
  return {
    paymentHash: row.payment_hash,
    invoice: row.invoice,
    receiverPubkey: row.receiver_pubkey,
    amountSats: Number(row.amount_sats),
    bolt11: row.bolt11,
    zapRequest: row.zap_request,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    status: row.status,
    transferId: row.transfer_id,
    receiptEventId: row.receipt_event_id,
  };
}

/** Raw `member_spark_invoice` row as returned by the driver. */
interface MemberSparkInvoiceSqlRow {
  invoice: string;
  kind: 'pay';
  account_id: string;
  receiver_pubkey: string;
  amount_sats: number | string | bigint;
  created_at: Date | string;
  expires_at: Date | string;
  status: 'open' | 'notified';
  claimed_at: Date | string | null;
}

/** Columns of a `member_spark_invoice` read. */
const MEMBER_COLUMNS =
  'invoice, kind, account_id, receiver_pubkey, amount_sats, created_at, expires_at, status, claimed_at';

/** Driver timestamp as a `Date`. */
function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** Map a driver row to {@link MemberSparkInvoiceRow}. */
function mapMemberRow(row: MemberSparkInvoiceSqlRow): MemberSparkInvoiceRow {
  return {
    invoice: row.invoice,
    kind: row.kind,
    accountId: row.account_id,
    receiverPubkey: row.receiver_pubkey,
    amountSats: Number(row.amount_sats),
    createdAt: toDate(row.created_at),
    expiresAt: toDate(row.expires_at),
    status: row.status,
    claimedAt: row.claimed_at === null ? null : toDate(row.claimed_at),
  };
}

/** {@link SparkInvoiceStore} against the `spark_invoice` and `member_spark_invoice` tables. */
export class PostgresSparkInvoiceStore implements SparkInvoiceStore {
  readonly #sql: SqlClient;

  /**
   * @param sql - Parameter-bound SQL client (already migrated).
   */
  constructor(sql: SqlClient) {
    this.#sql = sql;
  }

  /**
   * Insert a new invoice; on a conflicting payment hash only move an open row's
   * `created_at` forward. Then read the stored invoice string back.
   *
   * @param row - New invoice.
   * @returns The stored invoice string for that payment hash.
   * @throws Propagates SQL failures.
   */
  async issue(row: SparkInvoiceIssue): Promise<string> {
    await this.#sql.execute(
      `INSERT INTO spark_invoice
  (payment_hash, invoice, receiver_pubkey, amount_sats, bolt11, zap_request, created_at, status)
VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')
ON CONFLICT (payment_hash) DO UPDATE
SET created_at = GREATEST(spark_invoice.created_at, EXCLUDED.created_at)
WHERE spark_invoice.status = 'open'`,
      [
        row.paymentHash,
        row.invoice,
        row.receiverPubkey,
        row.amountSats,
        row.bolt11,
        row.zapRequest,
        row.createdAt.toISOString(),
      ],
    );
    const stored = await this.#sql.query<{ invoice: string }>(
      `SELECT invoice FROM spark_invoice WHERE payment_hash = $1`,
      [row.paymentHash],
    );
    /* v8 ignore next -- the row was inserted or already existed just above */
    return stored[0]?.invoice ?? row.invoice;
  }

  /**
   * Open rows issued at or after `since`, ordered by `created_at`.
   *
   * @param since - Window start.
   * @returns The matching rows.
   * @throws Propagates SQL failures.
   */
  async listOpen(since: Date): Promise<SparkInvoiceRow[]> {
    const rows = await this.#sql.query<SparkInvoiceSqlRow>(
      `SELECT payment_hash, invoice, receiver_pubkey, amount_sats, bolt11, zap_request,
       created_at, status, transfer_id, receipt_event_id
FROM spark_invoice
WHERE status = 'open' AND created_at >= $1
ORDER BY created_at ASC, payment_hash ASC`,
      [since.toISOString()],
    );
    return rows.map(mapRow);
  }

  /**
   * Rows whose `payment_hash` (primary key) is in the bound array.
   *
   * @param paymentHashes - Payment hashes of zap invoices; an empty list reads nothing.
   * @returns The matching rows.
   * @throws Propagates SQL failures.
   */
  async listByPaymentHashes(paymentHashes: readonly string[]): Promise<SparkInvoiceRow[]> {
    if (paymentHashes.length === 0) {
      return [];
    }
    const rows = await this.#sql.query<SparkInvoiceSqlRow>(
      `SELECT payment_hash, invoice, receiver_pubkey, amount_sats, bolt11, zap_request,
       created_at, status, transfer_id, receipt_event_id
FROM spark_invoice
WHERE payment_hash = ANY($1::text[])`,
      [postgresTextArrayLiteral(paymentHashes)],
    );
    return rows.map(mapRow);
  }

  /**
   * One statement: a page of at most `limit` open rows from
   * `spark_invoice_open_created_idx`, between `since` (or `after`) and
   * `before`, and per row whether an outgoing `completed` or `pending`
   * `wallet_transfer` of the payer account of its `message_invoice`
   * (`message_invoice_ok_payment_hash_idx`) names the invoice; the transfers
   * are read by the `account_id` prefix of an index. Both invoice strings are
   * compared as `lower(btrim(…))`, like the till receipts of `wallet_transfer`.
   *
   * @param since - Start of the pass: without `after`, rows with `created_at` before it are left out.
   * @param before - Rows with `created_at` at or after this time are left out.
   * @param after - Position of the last row already read, or `null`.
   * @param limit - Most open rows one call reads.
   * @returns The sent rows and the position to continue from.
   * @throws Propagates SQL failures.
   */
  async listSentBefore(
    since: Date,
    before: Date,
    after: SparkInvoiceCursor | null,
    limit: number,
  ): Promise<SentSparkInvoicePage> {
    const rows = await this.#sql.query<SparkInvoiceSqlRow & { sent: boolean }>(
      `WITH page AS (
  SELECT payment_hash, invoice, receiver_pubkey, amount_sats, bolt11, zap_request,
         created_at, status, transfer_id, receipt_event_id
  FROM spark_invoice
  WHERE status = 'open' AND created_at < $1
  AND (created_at, payment_hash) > ($2::timestamptz, $3::text)
  ORDER BY created_at ASC, payment_hash ASC
  LIMIT $4
)
SELECT page.*, EXISTS (
  SELECT 1
  FROM message_invoice
  JOIN wallet_transfer ON wallet_transfer.account_id = message_invoice.payer_account_id
  WHERE message_invoice.payment_hash = page.payment_hash AND message_invoice.result = 'ok'
  AND wallet_transfer.direction = 'out' AND wallet_transfer.status IN ('pending', 'completed')
  AND lower(btrim(wallet_transfer.spark_invoice)) = lower(btrim(page.invoice))
) AS sent
FROM page
ORDER BY page.created_at ASC, page.payment_hash ASC`,
      [
        before.toISOString(),
        (after?.createdAt ?? since).toISOString(),
        after?.paymentHash ?? '',
        limit,
      ],
    );
    return {
      rows: rows.filter((row) => row.sent).map(mapRow),
      next: nextPosition(rows.map(mapRow), limit),
    };
  }

  /**
   * Earliest `transfer_created_at` of the outgoing `completed` or `pending`
   * `wallet_transfer` rows of the payer account that name the row's invoice:
   * `spark_invoice` by primary key, `message_invoice` by
   * `message_invoice_ok_payment_hash_idx`, the transfers by the `account_id`
   * prefix of an index.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @returns The time, or `null` when no such transfer or no time is stored.
   * @throws Propagates SQL failures.
   */
  async sentAt(paymentHash: string): Promise<Date | null> {
    const rows = await this.#sql.query<{ sent_at: Date | string | null }>(
      `SELECT MIN(wallet_transfer.transfer_created_at) AS sent_at
FROM spark_invoice
JOIN message_invoice ON message_invoice.payment_hash = spark_invoice.payment_hash
JOIN wallet_transfer ON wallet_transfer.account_id = message_invoice.payer_account_id
WHERE spark_invoice.payment_hash = $1 AND message_invoice.result = 'ok'
AND wallet_transfer.direction = 'out' AND wallet_transfer.status IN ('pending', 'completed')
AND lower(btrim(wallet_transfer.spark_invoice)) = lower(btrim(spark_invoice.invoice))`,
      [paymentHash],
    );
    const sentAt = rows[0]?.sent_at ?? null;
    return sentAt === null ? null : toDate(sentAt);
  }

  /**
   * The distinct transfer IDs over the same join as {@link sentAt}. Two of
   * them cannot both have paid the invoice, so then none is named.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @returns The transfer ID, or `null` when none or more than one is stored.
   * @throws Propagates SQL failures.
   */
  async sentTransferId(paymentHash: string): Promise<string | null> {
    const rows = await this.#sql.query<{ transfer_id: string }>(
      `SELECT DISTINCT wallet_transfer.transfer_id
FROM spark_invoice
JOIN message_invoice ON message_invoice.payment_hash = spark_invoice.payment_hash
JOIN wallet_transfer ON wallet_transfer.account_id = message_invoice.payer_account_id
WHERE spark_invoice.payment_hash = $1 AND message_invoice.result = 'ok'
AND wallet_transfer.direction = 'out' AND wallet_transfer.status IN ('pending', 'completed')
AND lower(btrim(wallet_transfer.spark_invoice)) = lower(btrim(spark_invoice.invoice))
LIMIT 2`,
      [paymentHash],
    );
    const [only, second] = rows;
    return only === undefined || second !== undefined ? null : only.transfer_id;
  }

  /**
   * One conditional `UPDATE … WHERE status = 'open'` setting the transfer id
   * and receipt id.
   *
   * @param paymentHash - Payment hash of the zap invoice.
   * @param transferId - Spark transfer id (hex), or `null`.
   * @param receiptEventId - Id of the zap receipt built for the transfer.
   * @returns `true` only when this call changed the row from `open`.
   * @throws Propagates SQL failures.
   */
  async markSettled(
    paymentHash: string,
    transferId: string | null,
    receiptEventId: string,
  ): Promise<boolean> {
    const rows = await this.#sql.query<{ payment_hash: string }>(
      `UPDATE spark_invoice
SET status = 'settled', transfer_id = $2, receipt_event_id = $3
WHERE payment_hash = $1 AND status = 'open'
RETURNING payment_hash`,
      [paymentHash, transferId, receiptEventId],
    );
    return rows.length > 0;
  }

  /**
   * One statement, so the insert and the trim commit together: a
   * data-modifying CTE inserts the invoice (`ON CONFLICT (invoice) DO NOTHING`),
   * and the outer `DELETE` removes that account's other open, unclaimed
   * (`claimed_at IS NULL`) member invoices outside the newest
   * {@link MEMBER_SPARK_INVOICE_CAP} − 1. Concurrent calls
   * for one account can each miss the others' rows and briefly leave more
   * open rows; that account's next call trims back.
   *
   * @param row - New member invoice.
   * @returns Resolves when stored.
   * @throws Propagates SQL failures.
   */
  async issueMember(row: MemberSparkInvoiceIssue): Promise<void> {
    await this.#sql.execute(
      `WITH inserted AS (
  INSERT INTO member_spark_invoice
    (invoice, kind, account_id, receiver_pubkey, amount_sats, created_at, expires_at, status)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')
  ON CONFLICT (invoice) DO NOTHING
  RETURNING invoice
)
DELETE FROM member_spark_invoice
WHERE account_id = $3 AND status = 'open' AND claimed_at IS NULL AND invoice <> $1
AND invoice NOT IN (
  SELECT invoice FROM member_spark_invoice
  WHERE account_id = $3 AND status = 'open' AND claimed_at IS NULL AND invoice <> $1
  ORDER BY created_at DESC, invoice DESC
  LIMIT $8
)`,
      [
        row.invoice,
        row.kind,
        row.accountId,
        row.receiverPubkey,
        row.amountSats,
        row.createdAt.toISOString(),
        row.expiresAt.toISOString(),
        MEMBER_SPARK_INVOICE_CAP - 1,
      ],
    );
  }

  /**
   * Open, unclaimed member invoices with `expires_at` after `now`, ordered by
   * `created_at`.
   *
   * @param now - Current time.
   * @returns The matching rows.
   * @throws Propagates SQL failures.
   */
  async listOpenMember(now: Date): Promise<MemberSparkInvoiceRow[]> {
    const rows = await this.#sql.query<MemberSparkInvoiceSqlRow>(
      `SELECT ${MEMBER_COLUMNS}
FROM member_spark_invoice
WHERE status = 'open' AND claimed_at IS NULL AND expires_at > $1
ORDER BY created_at ASC, invoice ASC`,
      [now.toISOString()],
    );
    return rows.map(mapMemberRow);
  }

  /**
   * Claimed member invoices still in their retry window that are `open` or
   * whose claim is at least {@link MEMBER_SPARK_CLAIM_LEASE_MS} old, ordered
   * by `created_at`.
   *
   * @param now - Current time.
   * @returns The matching rows.
   * @throws Propagates SQL failures.
   */
  async listRetryMember(now: Date): Promise<MemberSparkInvoiceRow[]> {
    const rows = await this.#sql.query<MemberSparkInvoiceSqlRow>(
      `SELECT ${MEMBER_COLUMNS}
FROM member_spark_invoice
WHERE claimed_at IS NOT NULL AND expires_at > $1 AND (status = 'open' OR claimed_at <= $2)
ORDER BY created_at ASC, invoice ASC`,
      [
        new Date(now.getTime() - MEMBER_SPARK_PUSH_RETRY_MS).toISOString(),
        new Date(now.getTime() - MEMBER_SPARK_CLAIM_LEASE_MS).toISOString(),
      ],
    );
    return rows.map(mapMemberRow);
  }

  /**
   * One conditional `UPDATE … SET status = 'notified', claimed_at = now` for
   * an open row that expires after `now`, or a claimed row in its retry window
   * that is `open` or whose claim is at least {@link MEMBER_SPARK_CLAIM_LEASE_MS} old.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param now - Current time.
   * @returns `true` only when this call claimed the row.
   * @throws Propagates SQL failures.
   */
  async claimMemberNotified(invoice: string, now: Date): Promise<boolean> {
    const rows = await this.#sql.query<{ invoice: string }>(
      `UPDATE member_spark_invoice
SET status = 'notified', claimed_at = $2
WHERE invoice = $1 AND (
  (status = 'open' AND expires_at > $2)
  OR (claimed_at IS NOT NULL AND expires_at > $3 AND (status = 'open' OR claimed_at <= $4))
)
RETURNING invoice`,
      [
        invoice,
        now.toISOString(),
        new Date(now.getTime() - MEMBER_SPARK_PUSH_RETRY_MS).toISOString(),
        new Date(now.getTime() - MEMBER_SPARK_CLAIM_LEASE_MS).toISOString(),
      ],
    );
    return rows.length > 0;
  }

  /**
   * One conditional `UPDATE … SET status = 'open'` of a `notified` row whose
   * `claimed_at` is `claimedAt`; the claim time stays.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param claimedAt - The claim time this worker stored.
   * @returns `true` only when this call changed the row.
   * @throws Propagates SQL failures.
   */
  async releaseMemberNotified(invoice: string, claimedAt: Date): Promise<boolean> {
    const rows = await this.#sql.query<{ invoice: string }>(
      `UPDATE member_spark_invoice
SET status = 'open'
WHERE invoice = $1 AND status = 'notified' AND claimed_at = $2
RETURNING invoice`,
      [invoice, claimedAt.toISOString()],
    );
    return rows.length > 0;
  }

  /**
   * One conditional `UPDATE … SET claimed_at = NULL` of a `notified` row
   * whose `claimed_at` is `claimedAt`.
   *
   * @param invoice - The `spark1…` invoice string.
   * @param claimedAt - The claim time this worker stored.
   * @returns `true` only when this call changed the row.
   * @throws Propagates SQL failures.
   */
  async completeMemberNotified(invoice: string, claimedAt: Date): Promise<boolean> {
    const rows = await this.#sql.query<{ invoice: string }>(
      `UPDATE member_spark_invoice
SET claimed_at = NULL
WHERE invoice = $1 AND status = 'notified' AND claimed_at = $2
RETURNING invoice`,
      [invoice, claimedAt.toISOString()],
    );
    return rows.length > 0;
  }

  /**
   * Delete member invoices with `expires_at` at or before `now`, except
   * claimed rows whose `expires_at` plus {@link MEMBER_SPARK_PUSH_RETRY_MS}
   * is after `now`, and except paid rows until two days after their expiry.
   * The table's trigger would keep those too, but only after the `DELETE` had
   * locked them; it stays for a container of an earlier version.
   *
   * @param now - Current time.
   * @returns How many rows were deleted.
   * @throws Propagates SQL failures.
   */
  async pruneMember(now: Date): Promise<number> {
    const rows = await this.#sql.query<{ invoice: string }>(
      `DELETE FROM member_spark_invoice
WHERE expires_at <= $1 AND (claimed_at IS NULL OR expires_at <= $2)
AND NOT (${keptMemberRowSql('member_spark_invoice')})
RETURNING invoice`,
      [now.toISOString(), new Date(now.getTime() - MEMBER_SPARK_PUSH_RETRY_MS).toISOString()],
    );
    return rows.length;
  }
}
