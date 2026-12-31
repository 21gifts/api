/**
 * Persistence for `fond_payout`: the decided payout instructions a `fond`
 * member pays from its own in-app wallet when `PAYOUT_SIGNER=fond`.
 *
 * A row is written by the ping path with the already-decided amount and
 * comment. The member-session `/fond` route then requests the invoice; the
 * paid worker detects its settlement. `fond_deposit_address` holds the
 * on-chain deposit address the Fond account registers for its own wallet.
 * Column layout matches `docs/schema/fond_payout.sql`.
 */

import type { SqlClient } from '@/lib/auth/sql';
import { fiatAmountToCents, formatCents } from '@/lib/credit-repayment';
import { postgresTextArrayLiteral } from '@/lib/postgres-text-array';

/** How long an `issuing` or `settling` claim is trusted before restart recovery. */
export const FOND_CLAIM_LEASE_MS = 120_000;

/**
 * How long an open row may wait before `GET /fond/health` reports it overdue.
 *
 * Fifteen minutes. This is not the claim lease (`FOND_CLAIM_LEASE_MS`), which
 * only bounds one invoice request or settlement claim.
 */
export const FOND_OVERDUE_MS = 15 * 60_000;

/** Payout kinds the API decides. Matches the `kind` CHECK constraint. */
export type FondPayoutKind = 'daily' | 'moderator' | 'welcome';

/** Row lifecycle. Matches the `status` CHECK constraint. */
export type FondPayoutStatus = 'owed' | 'issuing' | 'invoiced' | 'settling' | 'paid' | 'failed';

/** One queued payout. Never logged with its address. */
export interface FondPayoutRow {
  /** Opaque unique id. */
  id: string;
  /** UTC day the payout is booked on (`YYYY-MM-DD`). */
  utcDay: string;
  /** Payout kind. */
  kind: FondPayoutKind;
  /** Recipient Lightning Address as decided. */
  address: string;
  /** Decided USD amount string, e.g. `1.00`. */
  amountUsd: string;
  /** Decided comment. */
  comment: string;
  /** Daily/welcome trigger post id, or `null`. */
  messageId: string | null;
  /** Moderator trigger message id, or `null`. */
  groupMessageId: string | null;
  /** Lifecycle status. */
  status: FondPayoutStatus;
  /** Short failure reason when `failed`, else `null`. */
  failure: string | null;
  /** Invoice id returned by the issue logic, or `null`. */
  invoiceId: string | null;
  /** Invoice payment hash, or `null`. */
  paymentHash: string | null;
  /** Invoice BOLT11, or `null`. */
  bolt11: string | null;
  /** Fee-free Spark invoice for the BOLT11, or `null` when none was issued. */
  sparkInvoice: string | null;
  /** Invoice amount in millisatoshis, or `null` before `setInvoiced`. */
  amountMsat: number | null;
  /** Time the row entered `issuing` or `settling`, or `null` in a stable state. */
  claimedAt: Date | null;
  /** Enqueue time. */
  createdAt: Date;
  /** Last status or invoice change. */
  updatedAt: Date;
}

/** A decided instruction the queue sink writes. */
export interface FondPayoutEnqueue {
  /** New row id. */
  id: string;
  /** UTC day key (`YYYY-MM-DD`). */
  utcDay: string;
  /** Payout kind. */
  kind: FondPayoutKind;
  /** Recipient Lightning Address. */
  address: string;
  /** Decided USD amount string. */
  amountUsd: string;
  /** Decided comment. */
  comment: string;
  /** Daily/welcome trigger post id, or `null`. */
  messageId: string | null;
  /** Moderator trigger message id, or `null`. */
  groupMessageId: string | null;
}

/** Paid payout totals. */
export interface FondPayoutTotals {
  /** Number of rows with status `paid`. */
  payoutsPaid: number;
  /** Sum of `amount_usd` for paid rows, two-decimal USD text. */
  payoutsPaidUsd: string;
}

/** Invoice fields stored when the issue logic returns an invoice. */
export interface FondPayoutInvoice {
  /** Invoice id returned by the issue logic. */
  invoiceId: string;
  /** Invoice payment hash. */
  paymentHash: string;
  /** Invoice BOLT11. */
  bolt11: string;
  /**
   * Fee-free Spark invoice, or `null`/omitted when issuing it failed or was
   * off. Omitted callers store `NULL`.
   */
  sparkInvoice?: string | null;
  /** Invoice amount in millisatoshis. */
  amountMsat: number;
}

/**
 * Persistence port for `fond_payout`.
 *
 * `enqueue` dedupes: at most one `daily`/`moderator` row per
 * `(utc_day, kind, address)` and one `welcome` row per `(kind, address)`.
 */
export interface FondPayoutStore {
  /**
   * Insert one decided payout unless a dedupe key already exists.
   *
   * @param row - Decided instruction.
   * @returns `'accepted'` for a new or already-queued row; `'paid'` when the
   *   existing row is already `paid`; `'failed'` when a conflict is reported
   *   but the existing row cannot be read back.
   */
  enqueue(row: FondPayoutEnqueue): Promise<'accepted' | 'paid' | 'failed'>;

  /**
   * Aggregate rows whose status is `paid`.
   *
   * @returns Count and exact two-decimal USD sum.
   */
  paidTotals(): Promise<FondPayoutTotals>;

  /**
   * Stored USD amounts of paid rows by payment hash or invoice.
   *
   * @param hashes - Wallet payment hashes of one page.
   * @param invoices - Wallet invoices of one page, matched against `spark_invoice` or `bolt11`.
   * @returns The stored `amount_usd` string by every requested hash or invoice of each matched
   *   paid row, or no entry when the stored amount is not a valid non-negative USD amount with at
   *   most two decimals; an empty map without a read when both inputs are empty.
   */
  paidUsdByPaymentHashOrInvoice(hashes: string[], invoices: string[]): Promise<Map<string, string>>;

  /**
   * Rows of `utcDay` with status `owed`, `issuing`, `invoiced`, or `settling`,
   * oldest first.
   *
   * @param utcDay - UTC day key `YYYY-MM-DD`.
   * @returns Caller-owned copies.
   */
  listOpen(utcDay: string): Promise<FondPayoutRow[]>;

  /**
   * One row by id.
   *
   * @param id - Row id.
   * @returns A caller-owned copy, or `undefined`.
   */
  get(id: string): Promise<FondPayoutRow | undefined>;

  /**
   * Atomically move one `owed` row of `utcDay` to `issuing` before any
   * invoice is requested. A row of any other status or day is unchanged.
   *
   * @param id - Row id.
   * @param utcDay - UTC day key the row must belong to.
   * @returns The claimed row, or `null` when another caller won or the row is not payable.
   */
  claimForInvoice(id: string, utcDay: string): Promise<FondPayoutRow | null>;

  /**
   * Re-claim an `issuing` row whose lease expired after a restart. A BOLT11 is
   * only returned to a caller after `setInvoiced` stored it, so a stale
   * `issuing` row never handed an invoice out.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The re-claimed row, or `undefined` when the row is fresh or not issuing.
   */
  claimStaleIssuing(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined>;

  /**
   * Store the issued invoice and move an `issuing` row to `invoiced`. A row
   * of any other status is left unchanged.
   *
   * @param id - Row id.
   * @param invoice - Invoice fields from the issue logic.
   * @returns The updated row, or `undefined` when the row is missing or not issuing.
   */
  setInvoiced(id: string, invoice: FondPayoutInvoice): Promise<FondPayoutRow | undefined>;

  /**
   * Move an `issuing` row to `failed` with a short reason.
   *
   * @param id - Row id.
   * @param failure - Client-facing issue error text.
   * @returns The updated row, or `undefined` when the row is missing or not issuing.
   */
  markFailed(id: string, failure: string): Promise<FondPayoutRow | undefined>;

  /**
   * Move an `issuing` row back to `owed` when no invoice exists.
   *
   * @param id - Row id.
   * @returns The updated row, or `undefined` when the row is missing or not issuing.
   */
  releaseClaim(id: string): Promise<FondPayoutRow | undefined>;

  /**
   * Atomically claim one `invoiced` row for settlement by moving it to
   * `settling`. The lock is distinct from the terminal `paid` status, so a
   * concurrent tick can tell a running settlement from a finished one.
   *
   * @param id - Row id.
   * @returns The claimed row, or `undefined` when the row is missing or not invoiced.
   */
  claimSettlement(id: string): Promise<FondPayoutRow | undefined>;

  /**
   * Mark a stale `settling` row `paid` when its gift already exists.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The updated row, or `undefined` when the row is fresh or not settling.
   */
  markStaleSettlingPaid(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined>;

  /**
   * Return a stale `settling` row to `invoiced` when its gift does not exist.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The updated row, or `undefined` when the row is fresh or not settling.
   */
  restoreStaleSettling(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined>;

  /**
   * Move a `settling` row to `paid` after its settlement succeeded.
   *
   * @param id - Row id.
   * @returns The updated row, or `undefined` when the row is missing or not settling.
   */
  markPaid(id: string): Promise<FondPayoutRow | undefined>;

  /**
   * Move a `settling` row back to `invoiced` when settlement failed, so a
   * later worker tick can settle again.
   *
   * @param id - Row id.
   * @returns The updated row, or `undefined` when the row is missing or not settling.
   */
  releaseSettlement(id: string): Promise<FondPayoutRow | undefined>;

  /**
   * Read the on-chain deposit address stored for an account.
   *
   * @param accountId - Account id.
   * @returns The stored address, or `null` when none is stored.
   */
  depositAddress(accountId: string): Promise<string | null>;

  /**
   * Store the on-chain deposit address of an account, replacing a previous
   * one. The same address again writes nothing.
   *
   * @param accountId - Account id.
   * @param address - Bitcoin mainnet address, already validated.
   * @returns `true` when the stored address changed, `false` when it was already stored.
   */
  setDepositAddress(accountId: string, address: string): Promise<boolean>;
}

/** Idempotent DDL (matches `docs/schema/fond_payout.sql`). */
export const FOND_PAYOUT_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS fond_payout (
  id uuid PRIMARY KEY,
  utc_day date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('daily', 'moderator', 'welcome')),
  address text NOT NULL,
  amount_usd text NOT NULL,
  comment text NOT NULL,
  message_id text,
  group_message_id text,
  status text NOT NULL CHECK
    (status IN ('owed', 'issuing', 'invoiced', 'settling', 'paid', 'failed')),
  failure text,
  invoice_id text,
  payment_hash text,
  bolt11 text,
  spark_invoice text,
  amount_msat bigint,
  claimed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)`,
  `ALTER TABLE fond_payout DROP CONSTRAINT IF EXISTS fond_payout_status_check`,
  `ALTER TABLE fond_payout ADD CONSTRAINT fond_payout_status_check
    CHECK (status IN ('owed', 'issuing', 'invoiced', 'settling', 'paid', 'failed'))`,
  `ALTER TABLE fond_payout ADD COLUMN IF NOT EXISTS amount_msat bigint`,
  `ALTER TABLE fond_payout ADD COLUMN IF NOT EXISTS claimed_at timestamptz NULL`,
  `ALTER TABLE fond_payout ADD COLUMN IF NOT EXISTS spark_invoice text NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS fond_payout_daily_moderator_uidx
    ON fond_payout (utc_day, kind, address)
    WHERE kind IN ('daily', 'moderator')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS fond_payout_welcome_uidx
    ON fond_payout (kind, address)
    WHERE kind = 'welcome'`,
  `CREATE TABLE IF NOT EXISTS fond_deposit_address (
  account_id uuid PRIMARY KEY REFERENCES account (id),
  address text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`,
];

/**
 * Apply {@link FOND_PAYOUT_SCHEMA_SQL} in order. Idempotent.
 *
 * @param sql - Parameter-bound SQL client.
 * @returns Resolves when every statement has executed.
 */
export async function migrateFondPayoutSchema(sql: SqlClient): Promise<void> {
  for (const statement of FOND_PAYOUT_SCHEMA_SQL) {
    await sql.execute(statement);
  }
}

/** Dedupe key shared by the InMemory adapter and the conflict lookup. */
function dedupeKey(row: Pick<FondPayoutRow, 'utcDay' | 'kind' | 'address'>): string {
  return row.kind === 'welcome'
    ? `welcome\u0000${row.address}`
    : `${row.utcDay}\u0000${row.kind}\u0000${row.address}`;
}

/** Caller-owned copy of a row. */
function copyRow(row: FondPayoutRow): FondPayoutRow {
  return {
    ...row,
    claimedAt: row.claimedAt === null ? null : new Date(row.claimedAt),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

/** Exact cents of a stored USD string, or a hard failure for a corrupt paid row. */
function storedUsdCents(amountUsd: string): bigint {
  const cents = fiatAmountToCents(amountUsd);
  if (cents === null) {
    throw new Error('invalid stored payout amount');
  }
  return cents;
}

/** The stored USD text when it is a valid non-negative amount with at most two decimals. */
function storedUsdAmount(amountUsd: string): string | null {
  return /^(0|[1-9]\d*)(\.\d{1,2})?$/.test(amountUsd) ? amountUsd : null;
}

/** Process-local {@link FondPayoutStore}; starts empty. */
export class InMemoryFondPayoutStore implements FondPayoutStore {
  readonly #rows = new Map<string, FondPayoutRow>();
  readonly #now: () => number;

  /**
   * @param now - Clock for `createdAt`/`updatedAt` (default `Date.now`).
   */
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * Insert unless a dedupe key already exists.
   *
   * @param row - Decided instruction.
   * @returns `'accepted'` for a new or already-queued row; `'paid'` when the existing row is paid.
   */
  async enqueue(row: FondPayoutEnqueue): Promise<'accepted' | 'paid' | 'failed'> {
    const key = dedupeKey({ utcDay: row.utcDay, kind: row.kind, address: row.address });
    const existing = [...this.#rows.values()].find(
      (item) => dedupeKey({ utcDay: item.utcDay, kind: item.kind, address: item.address }) === key,
    );
    if (existing !== undefined) {
      return existing.status === 'paid' ? 'paid' : 'accepted';
    }
    const at = new Date(this.#now());
    this.#rows.set(row.id, {
      ...row,
      status: 'owed',
      failure: null,
      invoiceId: null,
      paymentHash: null,
      bolt11: null,
      sparkInvoice: null,
      amountMsat: null,
      claimedAt: null,
      createdAt: at,
      updatedAt: at,
    });
    return 'accepted';
  }

  /**
   * Count paid rows and sum their stored USD strings in cents.
   *
   * @returns Paid count and exact two-decimal USD total.
   * @throws When a paid row stores an amount that is not a decimal USD string.
   */
  async paidTotals(): Promise<FondPayoutTotals> {
    let payoutsPaid = 0;
    let cents = 0n;
    for (const row of this.#rows.values()) {
      if (row.status !== 'paid') {
        continue;
      }
      payoutsPaid += 1;
      cents += storedUsdCents(row.amountUsd);
    }
    return { payoutsPaid, payoutsPaidUsd: formatCents(cents) };
  }

  /**
   * Stored USD amounts of paid rows by payment hash or invoice.
   *
   * @param hashes - Wallet payment hashes of one page.
   * @param invoices - Wallet invoices of one page.
   * @returns The stored `amountUsd` string by every requested hash or invoice of each matched
   *   paid row, or no entry when the stored amount is not a valid non-negative USD amount with at
   *   most two decimals.
   */
  async paidUsdByPaymentHashOrInvoice(
    hashes: string[],
    invoices: string[],
  ): Promise<Map<string, string>> {
    const paid = new Map<string, string>();
    if (hashes.length + invoices.length === 0) {
      return paid;
    }
    const wantedHashes = new Set(hashes);
    const wantedInvoices = new Set(invoices);
    for (const row of this.#rows.values()) {
      if (row.status !== 'paid') {
        continue;
      }
      const matchedKeys: string[] = [];
      if (row.paymentHash !== null && wantedHashes.has(row.paymentHash)) {
        matchedKeys.push(row.paymentHash);
      }
      for (const invoice of [row.sparkInvoice, row.bolt11]) {
        if (invoice !== null && wantedInvoices.has(invoice)) {
          matchedKeys.push(invoice);
        }
      }
      if (matchedKeys.length === 0) {
        continue;
      }
      const amountUsd = storedUsdAmount(row.amountUsd);
      if (amountUsd === null) {
        continue;
      }
      for (const key of matchedKeys) {
        paid.set(key, amountUsd);
      }
    }
    return paid;
  }

  /**
   * Rows of `utcDay` with status `owed`, `issuing`, `invoiced`, or `settling`,
   * oldest first.
   *
   * @param utcDay - UTC day key.
   * @returns Copies, oldest first.
   */
  async listOpen(utcDay: string): Promise<FondPayoutRow[]> {
    return [...this.#rows.values()]
      .filter(
        (row) =>
          row.utcDay === utcDay &&
          (row.status === 'owed' ||
            row.status === 'issuing' ||
            row.status === 'invoiced' ||
            row.status === 'settling'),
      )
      .sort(
        (left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() ||
          (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      )
      .map(copyRow);
  }

  /**
   * One row by id.
   *
   * @param id - Row id.
   * @returns A copy, or `undefined`.
   */
  async get(id: string): Promise<FondPayoutRow | undefined> {
    const row = this.#rows.get(id);
    return row === undefined ? undefined : copyRow(row);
  }

  /**
   * Atomically claim an owed row of one UTC day for invoice issue.
   *
   * @param id - Row id.
   * @param utcDay - UTC day key the row must belong to.
   * @returns The claimed copy, or `null` when not owed on that day.
   */
  async claimForInvoice(id: string, utcDay: string): Promise<FondPayoutRow | null> {
    const current = this.#rows.get(id);
    if (current === undefined || current.utcDay !== utcDay || current.status !== 'owed') {
      return null;
    }
    const next = {
      ...current,
      status: 'issuing' as const,
      claimedAt: new Date(this.#now()),
      updatedAt: new Date(this.#now()),
    };
    this.#rows.set(id, next);
    return copyRow(next);
  }

  /**
   * Re-claim an `issuing` row whose claim is older than `claimedBefore`.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The re-claimed copy, or `undefined` when fresh or not issuing.
   */
  async claimStaleIssuing(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined> {
    const current = this.#rows.get(id);
    if (
      current === undefined ||
      current.status !== 'issuing' ||
      (current.claimedAt !== null && current.claimedAt.getTime() >= claimedBefore.getTime())
    ) {
      return undefined;
    }
    const next = { ...current, claimedAt: new Date(this.#now()), updatedAt: new Date(this.#now()) };
    this.#rows.set(id, next);
    return copyRow(next);
  }

  /**
   * Store the invoice and move an `issuing` row to `invoiced`.
   *
   * @param id - Row id.
   * @param invoice - Invoice fields.
   * @returns The updated copy, or `undefined` when not issuing.
   */
  async setInvoiced(id: string, invoice: FondPayoutInvoice): Promise<FondPayoutRow | undefined> {
    return this.#transition(id, ['issuing'], (row) => ({
      ...row,
      status: 'invoiced',
      failure: null,
      claimedAt: null,
      invoiceId: invoice.invoiceId,
      paymentHash: invoice.paymentHash,
      bolt11: invoice.bolt11,
      sparkInvoice: invoice.sparkInvoice ?? null,
      amountMsat: invoice.amountMsat,
    }));
  }

  /**
   * Move an `issuing` row to `failed`.
   *
   * @param id - Row id.
   * @param failure - Short reason.
   * @returns The updated copy, or `undefined` when not issuing.
   */
  async markFailed(id: string, failure: string): Promise<FondPayoutRow | undefined> {
    return this.#transition(id, ['issuing'], (row) => ({
      ...row,
      status: 'failed',
      failure,
      claimedAt: null,
    }));
  }

  /**
   * Move an `issuing` row back to `owed` when issuing produced no invoice.
   *
   * @param id - Row id.
   * @returns The updated copy, or `undefined` when not issuing.
   */
  async releaseClaim(id: string): Promise<FondPayoutRow | undefined> {
    return this.#transition(id, ['issuing'], (row) => ({
      ...row,
      status: 'owed',
      failure: null,
      claimedAt: null,
    }));
  }

  /**
   * Atomically claim an `invoiced` row for settlement.
   *
   * @param id - Row id.
   * @returns The claimed copy, or `undefined` when not invoiced.
   */
  async claimSettlement(id: string): Promise<FondPayoutRow | undefined> {
    return this.#transition(id, ['invoiced'], (row) => ({
      ...row,
      status: 'settling',
      claimedAt: new Date(this.#now()),
    }));
  }

  /**
   * Mark a stale `settling` row `paid`.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The updated copy, or `undefined` when fresh or not settling.
   */
  async markStaleSettlingPaid(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined> {
    return this.#staleSettlementTransition(id, claimedBefore, 'paid');
  }

  /**
   * Return a stale `settling` row to `invoiced`.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The updated copy, or `undefined` when fresh or not settling.
   */
  async restoreStaleSettling(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined> {
    return this.#staleSettlementTransition(id, claimedBefore, 'invoiced');
  }

  #staleSettlementTransition(
    id: string,
    claimedBefore: Date,
    status: 'paid' | 'invoiced',
  ): FondPayoutRow | undefined {
    const current = this.#rows.get(id);
    if (
      current === undefined ||
      current.status !== 'settling' ||
      (current.claimedAt !== null && current.claimedAt.getTime() >= claimedBefore.getTime())
    ) {
      return undefined;
    }
    const next = {
      ...current,
      status,
      failure: status === 'paid' ? null : current.failure,
      claimedAt: null,
      updatedAt: new Date(this.#now()),
    };
    this.#rows.set(id, next);
    return copyRow(next);
  }

  /**
   * Move a `settling` row to `paid`.
   *
   * @param id - Row id.
   * @returns The updated copy, or `undefined` when not settling.
   */
  async markPaid(id: string): Promise<FondPayoutRow | undefined> {
    return this.#transition(id, ['settling'], (row) => ({
      ...row,
      status: 'paid',
      failure: null,
      claimedAt: null,
    }));
  }

  /**
   * Move a `settling` row back to `invoiced` after a settlement failure.
   *
   * @param id - Row id.
   * @returns The updated copy, or `undefined` when not settling.
   */
  async releaseSettlement(id: string): Promise<FondPayoutRow | undefined> {
    return this.#transition(id, ['settling'], (row) => ({
      ...row,
      status: 'invoiced',
      claimedAt: null,
    }));
  }

  readonly #depositAddresses = new Map<string, string>();

  /**
   * Read the stored on-chain deposit address.
   *
   * @param accountId - Account id.
   * @returns The stored address, or `null`.
   */
  async depositAddress(accountId: string): Promise<string | null> {
    return this.#depositAddresses.get(accountId) ?? null;
  }

  /**
   * Store the on-chain deposit address unless it is already stored.
   *
   * @param accountId - Account id.
   * @param address - Validated Bitcoin mainnet address.
   * @returns `true` when the stored address changed.
   */
  async setDepositAddress(accountId: string, address: string): Promise<boolean> {
    if (this.#depositAddresses.get(accountId) === address) {
      return false;
    }
    this.#depositAddresses.set(accountId, address);
    return true;
  }

  #transition(
    id: string,
    from: readonly FondPayoutStatus[],
    change: (row: FondPayoutRow) => FondPayoutRow,
  ): FondPayoutRow | undefined {
    const current = this.#rows.get(id);
    if (current === undefined || !from.includes(current.status)) {
      return undefined;
    }
    const next = { ...change(current), updatedAt: new Date(this.#now()) };
    this.#rows.set(id, next);
    return copyRow(next);
  }
}

/** One driver row of `fond_payout`. */
interface FondPayoutSqlRow {
  id: string;
  utc_day: string | Date;
  kind: FondPayoutKind;
  address: string;
  amount_usd: string;
  comment: string;
  message_id: string | null;
  group_message_id: string | null;
  status: FondPayoutStatus;
  failure: string | null;
  invoice_id: string | null;
  payment_hash: string | null;
  bolt11: string | null;
  spark_invoice: string | null;
  amount_msat: number | string | bigint | null;
  claimed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface FondPayoutTotalsSqlRow {
  payouts_paid: number | string | bigint;
  payouts_paid_usd: number | string | bigint | null;
}

interface FondPayoutPaidUsdSqlRow {
  payment_hash: string | null;
  spark_invoice: string | null;
  bolt11: string | null;
  amount_usd: string;
}

const FOND_PAYOUT_SELECT = `id, utc_day, kind, address, amount_usd, comment, message_id,
  group_message_id, status, failure, invoice_id, payment_hash, bolt11, spark_invoice, amount_msat,
  claimed_at, created_at, updated_at`;

/** Date-only text for a driver `date` value. */
function isoDay(value: string | Date): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
}

/** Timestamp for a driver value. */
function timestamp(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

/** Integer millisatoshis from a driver bigint, number, or string. */
function millisatoshis(value: number | string | bigint | null): number | null {
  if (value === null) {
    return null;
  }
  return Number(value);
}

/** Map one driver row. */
function mapRow(row: FondPayoutSqlRow): FondPayoutRow {
  return {
    id: row.id,
    utcDay: isoDay(row.utc_day),
    kind: row.kind,
    address: row.address,
    amountUsd: row.amount_usd,
    comment: row.comment,
    messageId: row.message_id,
    groupMessageId: row.group_message_id,
    status: row.status,
    failure: row.failure,
    invoiceId: row.invoice_id,
    paymentHash: row.payment_hash,
    bolt11: row.bolt11,
    sparkInvoice: row.spark_invoice,
    amountMsat: millisatoshis(row.amount_msat),
    claimedAt: row.claimed_at === null ? null : timestamp(row.claimed_at),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

/** {@link FondPayoutStore} against the `fond_payout` table. */
export class PostgresFondPayoutStore implements FondPayoutStore {
  readonly #sql: SqlClient;

  /**
   * @param sql - Parameter-bound SQL client (already migrated).
   */
  constructor(sql: SqlClient) {
    this.#sql = sql;
  }

  /**
   * Insert with `ON CONFLICT DO NOTHING`. On a conflict, read the existing
   * row's status: `paid` returns `'paid'`, every other status `'accepted'`,
   * and a missing row returns `'failed'`.
   *
   * @param row - Decided instruction.
   * @returns `'accepted'`, `'paid'`, or `'failed'`.
   * @throws Propagates SQL failures.
   */
  async enqueue(row: FondPayoutEnqueue): Promise<'accepted' | 'paid' | 'failed'> {
    const inserted = await this.#sql.query<{ id: string }>(
      `INSERT INTO fond_payout
  (id, utc_day, kind, address, amount_usd, comment, message_id, group_message_id, status)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'owed')
ON CONFLICT DO NOTHING
RETURNING id`,
      [
        row.id,
        row.utcDay,
        row.kind,
        row.address,
        row.amountUsd,
        row.comment,
        row.messageId,
        row.groupMessageId,
      ],
    );
    if (inserted.length > 0) {
      return 'accepted';
    }
    const existing =
      row.kind === 'welcome'
        ? await this.#sql.query<{ status: FondPayoutStatus }>(
            `SELECT status FROM fond_payout WHERE kind = 'welcome' AND address = $1`,
            [row.address],
          )
        : await this.#sql.query<{ status: FondPayoutStatus }>(
            `SELECT status FROM fond_payout WHERE utc_day = $1 AND kind = $2 AND address = $3`,
            [row.utcDay, row.kind, row.address],
          );
    const status = existing[0]?.status;
    if (status === undefined) {
      return 'failed';
    }
    return status === 'paid' ? 'paid' : 'accepted';
  }

  /**
   * Count paid rows and sum their stored USD strings in cents.
   *
   * @returns Paid count and exact two-decimal USD total.
   * @throws Propagates SQL failures.
   */
  async paidTotals(): Promise<FondPayoutTotals> {
    const rows = await this.#sql.query<FondPayoutTotalsSqlRow>(
      `SELECT COUNT(*)::bigint AS payouts_paid,
       COALESCE(SUM(round(amount_usd::numeric * 100)), 0)::bigint AS payouts_paid_usd
FROM fond_payout
WHERE status = 'paid'`,
    );
    const row = rows[0];
    const cents = BigInt(row?.payouts_paid_usd ?? 0);
    return {
      payoutsPaid: Number(row?.payouts_paid ?? 0),
      payoutsPaidUsd: formatCents(cents),
    };
  }

  /**
   * Stored USD amounts of paid rows by payment hash or invoice in one read.
   *
   * @param hashes - Wallet payment hashes of one page.
   * @param invoices - Wallet invoices of one page.
   * @returns The stored `amount_usd` string by every requested hash or invoice of each matched
   *   paid row, or no entry when the stored amount is not a valid non-negative USD amount with at
   *   most two decimals; an empty map without a query when both inputs are empty.
   * @throws Propagates SQL failures.
   */
  async paidUsdByPaymentHashOrInvoice(
    hashes: string[],
    invoices: string[],
  ): Promise<Map<string, string>> {
    const paid = new Map<string, string>();
    if (hashes.length + invoices.length === 0) {
      return paid;
    }
    const wantedHashes = new Set(hashes);
    const wantedInvoices = new Set(invoices);
    const rows = await this.#sql.query<FondPayoutPaidUsdSqlRow>(
      `SELECT payment_hash, spark_invoice, bolt11, amount_usd
FROM fond_payout
WHERE status = 'paid' AND (payment_hash = ANY($1::text[]) OR spark_invoice = ANY($2::text[]) OR bolt11 = ANY($2::text[]))`,
      [postgresTextArrayLiteral(hashes), postgresTextArrayLiteral(invoices)],
    );
    for (const row of rows) {
      const amountUsd = storedUsdAmount(row.amount_usd);
      if (amountUsd === null) {
        continue;
      }
      if (row.payment_hash !== null && wantedHashes.has(row.payment_hash)) {
        paid.set(row.payment_hash, amountUsd);
      }
      if (row.spark_invoice !== null && wantedInvoices.has(row.spark_invoice)) {
        paid.set(row.spark_invoice, amountUsd);
      }
      if (row.bolt11 !== null && wantedInvoices.has(row.bolt11)) {
        paid.set(row.bolt11, amountUsd);
      }
    }
    return paid;
  }

  /**
   * Rows of `utcDay` with status `owed`, `issuing`, `invoiced`, or `settling`,
   * oldest first.
   *
   * @param utcDay - UTC day key.
   * @returns The matching rows.
   * @throws Propagates SQL failures.
   */
  async listOpen(utcDay: string): Promise<FondPayoutRow[]> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `SELECT ${FOND_PAYOUT_SELECT}
FROM fond_payout
WHERE utc_day = $1 AND status IN ('owed', 'issuing', 'invoiced', 'settling')
ORDER BY created_at ASC, id ASC`,
      [utcDay],
    );
    return rows.map(mapRow);
  }

  /**
   * One row by id.
   *
   * @param id - Row id.
   * @returns The row, or `undefined`.
   * @throws Propagates SQL failures.
   */
  async get(id: string): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `SELECT ${FOND_PAYOUT_SELECT} FROM fond_payout WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Atomically move one `owed` row of `utcDay` to `issuing`.
   *
   * @param id - Row id.
   * @param utcDay - UTC day key the row must belong to.
   * @returns The claimed row, or `null` when another caller won or the row is not payable.
   * @throws Propagates SQL failures.
   */
  async claimForInvoice(id: string, utcDay: string): Promise<FondPayoutRow | null> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = 'issuing', claimed_at = now(), updated_at = now()
WHERE id = $1 AND utc_day = $2 AND status = 'owed'
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id, utcDay],
    );
    const row = rows[0];
    return row === undefined ? null : mapRow(row);
  }

  /**
   * Re-claim a stale `issuing` row.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The re-claimed row, or `undefined` when fresh or not issuing.
   * @throws Propagates SQL failures.
   */
  async claimStaleIssuing(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET claimed_at = now(), updated_at = now()
WHERE id = $1 AND status = 'issuing' AND claimed_at < $2
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id, claimedBefore],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Store the invoice and move an `issuing` row to `invoiced`.
   *
   * @param id - Row id.
   * @param invoice - Invoice fields.
   * @returns The updated row, or `undefined` when not issuing.
   * @throws Propagates SQL failures.
   */
  async setInvoiced(id: string, invoice: FondPayoutInvoice): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = 'invoiced', failure = NULL, claimed_at = NULL,
    invoice_id = $2, payment_hash = $3, bolt11 = $4, spark_invoice = $5, amount_msat = $6,
    updated_at = now()
WHERE id = $1 AND status = 'issuing'
RETURNING ${FOND_PAYOUT_SELECT}`,
      [
        id,
        invoice.invoiceId,
        invoice.paymentHash,
        invoice.bolt11,
        invoice.sparkInvoice ?? null,
        invoice.amountMsat,
      ],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Move an `issuing` row to `failed`.
   *
   * @param id - Row id.
   * @param failure - Short reason.
   * @returns The updated row, or `undefined` when not issuing.
   * @throws Propagates SQL failures.
   */
  async markFailed(id: string, failure: string): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = 'failed', failure = $2, claimed_at = NULL, updated_at = now()
WHERE id = $1 AND status = 'issuing'
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id, failure],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Move an `issuing` row back to `owed` when issuing produced no invoice.
   *
   * @param id - Row id.
   * @returns The updated row, or `undefined` when not issuing.
   * @throws Propagates SQL failures.
   */
  async releaseClaim(id: string): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = 'owed', failure = NULL, claimed_at = NULL, updated_at = now()
WHERE id = $1 AND status = 'issuing'
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Atomically move an `invoiced` row to `settling`.
   *
   * @param id - Row id.
   * @returns The claimed row, or `undefined` when not invoiced.
   * @throws Propagates SQL failures.
   */
  async claimSettlement(id: string): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = 'settling', claimed_at = now(), updated_at = now()
WHERE id = $1 AND status = 'invoiced'
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Mark a stale `settling` row `paid`.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The updated row, or `undefined` when fresh or not settling.
   * @throws Propagates SQL failures.
   */
  async markStaleSettlingPaid(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined> {
    return this.#staleSettlement(id, claimedBefore, 'paid');
  }

  /**
   * Return a stale `settling` row to `invoiced`.
   *
   * @param id - Row id.
   * @param claimedBefore - Exclusive claim-time cutoff.
   * @returns The updated row, or `undefined` when fresh or not settling.
   * @throws Propagates SQL failures.
   */
  async restoreStaleSettling(id: string, claimedBefore: Date): Promise<FondPayoutRow | undefined> {
    return this.#staleSettlement(id, claimedBefore, 'invoiced');
  }

  async #staleSettlement(
    id: string,
    claimedBefore: Date,
    status: 'paid' | 'invoiced',
  ): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = $3, claimed_at = NULL, updated_at = now()
WHERE id = $1 AND status = 'settling' AND claimed_at < $2
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id, claimedBefore, status],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Move a `settling` row to `paid`.
   *
   * @param id - Row id.
   * @returns The updated row, or `undefined` when not settling.
   * @throws Propagates SQL failures.
   */
  async markPaid(id: string): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = 'paid', failure = NULL, claimed_at = NULL, updated_at = now()
WHERE id = $1 AND status = 'settling'
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Move a `settling` row back to `invoiced` after a settlement failure.
   *
   * @param id - Row id.
   * @returns The updated row, or `undefined` when not settling.
   * @throws Propagates SQL failures.
   */
  async releaseSettlement(id: string): Promise<FondPayoutRow | undefined> {
    const rows = await this.#sql.query<FondPayoutSqlRow>(
      `UPDATE fond_payout
SET status = 'invoiced', claimed_at = NULL, updated_at = now()
WHERE id = $1 AND status = 'settling'
RETURNING ${FOND_PAYOUT_SELECT}`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  /**
   * Read `fond_deposit_address.address` for the account.
   *
   * @param accountId - Account id.
   * @returns The stored address, or `null`.
   * @throws Propagates SQL failures.
   */
  async depositAddress(accountId: string): Promise<string | null> {
    const rows = await this.#sql.query<{ address: string }>(
      'SELECT address FROM fond_deposit_address WHERE account_id = $1',
      [accountId],
    );
    return rows[0]?.address ?? null;
  }

  /**
   * Upsert the address; the conflict update runs only when the address
   * differs, so the same address writes no row and no `db_change`.
   *
   * @param accountId - Account id.
   * @param address - Validated Bitcoin mainnet address.
   * @returns `true` when a row was inserted or updated.
   * @throws Propagates SQL failures.
   */
  async setDepositAddress(accountId: string, address: string): Promise<boolean> {
    const rows = await this.#sql.query<{ account_id: string }>(
      `INSERT INTO fond_deposit_address (account_id, address)
VALUES ($1, $2)
ON CONFLICT (account_id) DO UPDATE SET address = EXCLUDED.address, updated_at = now()
WHERE fond_deposit_address.address IS DISTINCT FROM EXCLUDED.address
RETURNING account_id`,
      [accountId, address],
    );
    return rows.length === 1;
  }
}
