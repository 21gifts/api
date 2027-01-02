/**
 * Whether a Spark transfer paid a Spark invoice of this api
 * (`docs/shop-stablecoin-payment.md`, One transfer, one debt), asked before a
 * shop proof is accepted.
 *
 * The claim in `spark-transfer-claim.ts` decides between containers of this
 * version. This check covers what no claim tells: a debt that a container of
 * an earlier version credited or is about to credit, and a viewer that returns
 * no invoice field. It asks the coordinator, whose answer is also the only
 * proof on which an invoice is credited, about the api's own invoices over the
 * same sats to the same wallet.
 */

import type { SqlClient } from '@/lib/auth/sql';
import { logEvent } from '@/lib/log';
import type { FetchFn } from '@/lib/lnurlp';
import type { ShopSparkTransfer } from '@/lib/shop-spark';
import { SPARK_QUERY_LIMIT, querySparkInvoices } from '@/lib/spark-operator';
import { sparkTransferUuid } from '@/lib/spark-transfer-claim';

/** Rows older than this before the transfer are not credited any more (the recovery pass of the Spark invoice worker). */
const ZAP_INVOICE_AGE_MS = 91 * 24 * 60 * 60_000;
/** Longer than a till charge can be paid after its creation, clock differences included. */
const CHARGE_AGE_MS = 60 * 60_000;
/** Payouts of the transfer's day and this long before it are still watched. */
const FOND_PAYOUT_AGE_MS = 2 * 24 * 60 * 60_000;

/** A transfer a shop proof names, and the payment it is to pay. */
export interface ShopSparkDebtQuery {
  /** The shop. */
  accountId: string;
  /** Its wallet key. */
  walletPubkey: string;
  /** Price of the payment in sats. */
  amountSats: number;
  /** The transfer; its creation time is known. */
  transfer: ShopSparkTransfer & { createdAt: Date };
}

/**
 * `none`: no Spark invoice of this api was paid by the transfer; `debt`: one
 * was; `foreign`: it names an invoice this api did not issue; `undecided`: the
 * coordinator could not say, so the proof has to wait.
 */
export type ShopSparkDebtAnswer = 'none' | 'debt' | 'foreign' | 'undecided';

/** Says which debt a transfer paid, until `deadlineMs`. */
export type ShopSparkDebts = (
  query: ShopSparkDebtQuery,
  deadlineMs: number,
) => Promise<ShopSparkDebtAnswer>;

/**
 * The check of a memory boot: one process, whose claims know every credit. A
 * transfer that names an invoice counts as the debt of that invoice.
 *
 * @param query - The transfer and the payment.
 * @returns `debt` for a transfer with an invoice, else `none`.
 */
export const claimedSparkDebts: ShopSparkDebts = (query) =>
  Promise.resolve(query.transfer.sparkInvoice === null ? 'none' : 'debt');

/** Collaborators of {@link coordinatorSparkDebts}. */
export interface CoordinatorSparkDebtsDeps {
  /** Migrated SQL client. */
  sql: SqlClient;
  /** Spark coordinator base URL. */
  operatorUrl: string;
  /** Fetch for the coordinator (fake in tests). */
  fetchImpl: FetchFn;
  /** Clock in epoch milliseconds. */
  now: () => number;
}

/**
 * Whether this api issued a Spark invoice.
 *
 * @param sql - SQL client.
 * @param accountId - The shop.
 * @param invoice - The `spark1…` string a transfer names.
 * @returns `true` for a stored invoice.
 */
async function isOwnInvoice(sql: SqlClient, accountId: string, invoice: string): Promise<boolean> {
  const rows = await sql.query<{ own: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM spark_invoice WHERE invoice = $1)
  OR EXISTS (SELECT 1 FROM member_spark_invoice WHERE invoice = $1)
  OR EXISTS (SELECT 1 FROM pos_charge WHERE account_id = $2 AND spark_invoice = $1)
  OR EXISTS (SELECT 1 FROM fond_payout WHERE spark_invoice = $1) AS own`,
    [invoice.trim().toLowerCase(), accountId],
  );
  return rows[0]?.own === true;
}

/**
 * The api's Spark invoices the transfer can have paid: over the same sats, to
 * the same wallet, and still creditable when the transfer was created. An
 * invoice settled by another transfer is left out. A payout stores no wallet
 * key, so every recent one over the same sats counts.
 *
 * @param sql - SQL client.
 * @param query - The transfer and the payment.
 * @returns The invoice strings.
 */
async function payableInvoices(sql: SqlClient, query: ShopSparkDebtQuery): Promise<string[]> {
  const createdMs = query.transfer.createdAt.getTime();
  const rows = await sql.query<{ invoice: string }>(
    `SELECT invoice FROM spark_invoice
WHERE receiver_pubkey = $1 AND amount_sats = $2 AND created_at >= $4
AND (transfer_id IS NULL OR transfer_id = $7)
UNION
SELECT invoice FROM member_spark_invoice WHERE receiver_pubkey = $1 AND amount_sats = $2
UNION
SELECT spark_invoice FROM pos_charge
WHERE account_id = $3 AND amount_sats = $2 AND created_at >= $5 AND spark_invoice IS NOT NULL
UNION
SELECT spark_invoice FROM fond_payout
WHERE utc_day >= $6::date AND amount_msat = $2::bigint * 1000 AND spark_invoice IS NOT NULL`,
    [
      query.walletPubkey,
      query.amountSats,
      query.accountId,
      new Date(createdMs - ZAP_INVOICE_AGE_MS).toISOString(),
      new Date(createdMs - CHARGE_AGE_MS).toISOString(),
      new Date(createdMs - FOND_PAYOUT_AGE_MS).toISOString().slice(0, 10),
      query.transfer.id.replaceAll('-', ''),
    ],
  );
  return rows.map((row) => row.invoice);
}

/**
 * {@link ShopSparkDebts} over the stored invoices and the coordinator. Without
 * a candidate invoice it calls nobody. It asks only when a proof, or a read a
 * proof caused, is about to be decided; nothing polls.
 *
 * @param deps - Database, coordinator, fetch, and clock.
 * @returns The check.
 */
export function coordinatorSparkDebts(deps: CoordinatorSparkDebtsDeps): ShopSparkDebts {
  return async (query, deadlineMs) => {
    const { transfer } = query;
    if (transfer.sparkInvoice !== null) {
      return (await isOwnInvoice(deps.sql, query.accountId, transfer.sparkInvoice))
        ? 'debt'
        : 'foreign';
    }
    const invoices = await payableInvoices(deps.sql, query);
    const timeoutMs = deadlineMs - deps.now();
    if (invoices.length > 0 && timeoutMs <= 0) {
      return 'undecided';
    }
    const batches = Array.from({ length: Math.ceil(invoices.length / SPARK_QUERY_LIMIT) }, (_, i) =>
      invoices.slice(i * SPARK_QUERY_LIMIT, (i + 1) * SPARK_QUERY_LIMIT),
    );
    const answers = await Promise.all(
      batches.map((batch) =>
        querySparkInvoices(deps.operatorUrl, deps.fetchImpl, batch, timeoutMs),
      ),
    );
    const open = new Set(invoices);
    let isPaid = false;
    for (const answer of answers) {
      if (!answer.ok) {
        logEvent('shop.spark.debt_query_failed', { reason: answer.reason });
        continue;
      }
      for (const { invoice, status, transferId } of answer.invoices) {
        const paidBy = sparkTransferUuid(transferId);
        if (paidBy === transfer.id || (status === 'finalized' && paidBy === null)) {
          // Paid by this transfer, or by one the coordinator does not name.
          isPaid = true;
        } else if (paidBy !== null || (status !== 'pending' && status !== 'unknown')) {
          open.delete(invoice);
        }
      }
    }
    if (isPaid) {
      return 'debt';
    }
    // An invoice nobody answered for, or one being paid by an unnamed transfer.
    return open.size === 0 ? 'none' : 'undecided';
  };
}
