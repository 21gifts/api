import { Hono, type Context } from 'hono';
import type { Account, AuthStore } from '@/lib/auth/store';
import { resolveSession } from '@/lib/auth/service';
import { MISSING_REQUIREMENTS_ERROR, requireAction } from '@/lib/auth/requirements';
import { inspectBolt11, invoiceStillOpen, isNip57Invoice } from '@/lib/bolt11';
import {
  allocateRepayment,
  dueDayCount,
  fiatAmountToCents,
  formatCents,
  nextRepaymentPartIndex,
  parseRepaymentDescription,
  parseRepaymentPartDescription,
  payerDebtUnits,
  repaymentDescription,
  repaymentPartDescription,
  repaymentDueDate,
  repaymentLedger,
  repaymentSchedule,
  type RepaymentLedgerLine,
  repaymentStartMs,
  type RepaymentAllocationPart,
  type RepaymentSlice,
} from '@/lib/credit-repayment';
import type { LnurlServerConfig } from '@/lib/config';
import type { FxSpotQuote } from '@/lib/fx-spot';
import { fiatToSats, type GoalFiatCode } from '@/lib/goal-rate';
import { logEvent } from '@/lib/log';
import type { FetchFn } from '@/lib/lnurlp';
import { requestZapInvoice } from '@/lib/lnurl-pay';
import { callLnurlServer } from '@/lib/lnurl-server';
import type { MessageRow } from '@/lib/message';
import type { MessageInvoiceAttempt, MessageStore } from '@/lib/message-store';
import { ensureAccountNostrKey } from '@/lib/nostr/keys';
import { InvoiceRateLimiter, utcDayKey } from '@/lib/nostr/rate-limit';
import { resolveZapRelays } from '@/lib/nostr/relays';
import { signEventForAccount } from '@/lib/nostr/sign';
import { buildZapRequest, serializeZapRequest } from '@/lib/nostr/zap-request';
import type { VerifiedEvent } from 'nostr-tools/pure';
import { normalizeSignedEvent } from '@/lib/nostr/publish';
import { CANNOT_RECEIVE, lnurlServerFetch, receivingAddress } from '@/lib/receiving-address';
import { issueSparkInvoice } from '@/lib/spark-invoice';
import type { SparkInvoiceStore } from '@/lib/spark-invoice-store';
import { querySparkInvoices, type SparkInvoiceStatus } from '@/lib/spark-operator';
import { isSundayRestHeader } from '@/lib/sunday-rest';
import { bearerToken } from '@/routes/me';

const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What repayment needs from the forum routes. */
export interface RepaymentDeps {
  store: MessageStore;
  authStore: AuthStore;
  now: () => number;
  nostrKek?: Uint8Array;
  fetchImpl?: FetchFn;
  /** Last stored spot quote. Omitted or empty means fiat shares are unavailable. */
  fxSpot?: { latest(): Promise<FxSpotQuote | null> };
  /** LNURL server; omitted when off. A giver with a verified wallet is repaid on it. */
  lnurlServer?: LnurlServerConfig;
  /** Store for new Spark invoices; omitted when free in-app payments are off. */
  sparkInvoices?: SparkInvoiceStore;
  /**
   * Lookup of the Spark invoices stored for earlier bills. `createApp` passes
   * it also while free in-app payments are off, because a bill issued while
   * they were on can have been paid through Spark.
   */
  storedSparkInvoices?: Pick<SparkInvoiceStore, 'listByPaymentHashes' | 'issue'>;
  /**
   * Spark coordinator base URL that tells whether an old Spark invoice was
   * paid; omitted when free in-app payments are off, and an expired bill for a
   * replaced wallet that has a stored Spark invoice then holds its share.
   */
  sparkOperatorUrl?: string;
  /**
   * Test-only override of the process-wide invoice limiter. Omitted → the
   * module limiter (1/s, 20/h).
   */
  repaymentLimiter?: InvoiceRateLimiter;
}

const limiter = new InvoiceRateLimiter();

/**
 * The repayment invoice limiter: the test override, else the module limiter.
 *
 * @param deps - Route deps.
 * @returns The limiter both pay routes use.
 */
function repaymentLimiterOf(deps: RepaymentDeps): InvoiceRateLimiter {
  return deps.repaymentLimiter ?? limiter;
}

/**
 * Debt of one credit. Sats with no account are weight only when a fiat
 * snapshot is missing, and that weight is not repaid. Frozen fiat debt comes
 * only from its snapshot; an empty snapshot owes nothing.
 *
 * @param deps - Store.
 * @param row - Credit note.
 * @returns Payers, unassigned sats, and the units each account owes.
 */
async function creditOwed(
  deps: RepaymentDeps,
  row: MessageRow,
): Promise<{
  payers: Awaited<ReturnType<MessageStore['listCreditPayers']>>;
  unassignedSats: number;
  owed: ReturnType<typeof payerDebtUnits>;
}> {
  const payers = await deps.store.listCreditPayers(row.id);
  const unassignedSats = await deps.store.sumUnassignedCreditSats(row.id);
  const debtPayers =
    row.goalDebtFrozen && isFiatCredit(row)
      ? payers
      : [...payers, { accountId: '', sats: unassignedSats }];
  return {
    payers,
    unassignedSats,
    owed:
      row.goalDebtFrozen && isFiatCredit(row) && debtPayers.length === 0
        ? []
        : payerDebtUnits(
            row.goalCurrency,
            row.goalDebtFrozen && isFiatCredit(row) ? null : row.goalAmount,
            debtPayers,
          ),
  };
}

/** Most bills one `POST /messages/:id/repayment/due` makes; the rest come on the next call. */
export const REPAYMENT_BILLS_MAX = 60;

/** Characters of the note text in a `GET /me/loans` row. */
const LOAN_TEXT_CHARS = 160;

/** One paid part or open bill of a giver-day share. */
interface SharePart {
  partIndex: number;
  units: bigint;
}

/** An open invoice that still reserves part of a share. */
interface OpenSharePart extends RepaymentAllocationPart {
  open: true;
  description: string;
  /** Fixed sats of the invoice when it was minted. */
  amountSats: number;
}

/** One giver-day share with what is settled and what is open. */
interface ShareState {
  dayIndex: number;
  accountId: string;
  units: bigint;
  paidUnits: bigint;
  parts: SharePart[];
  openParts: OpenSharePart[];
  /** A legacy, oversized, or claim-only bill conflicts with the current remainder. */
  legacyOpen: boolean;
  nextPartIndex: number;
  /** Uncredited bills, open or expired, that pay a wallet the giver has replaced. */
  replacedBills: MessageInvoiceAttempt[];
  /** One of `replacedBills` is still payable, so no bill can be made yet. */
  replacedBillOpen: boolean;
  canReceive: boolean;
  /** The giver cannot receive, or had no verified wallet yet on the share's day: never behind. */
  excused: boolean;
}

/** Schedule state of one funded credit at `nowMs`. */
interface DuePlan {
  daysDue: number;
  /** Leading due days with no unpaid remainder that is not excused. */
  daysPaid: number;
  schedule: RepaymentSlice[];
  paid: Awaited<ReturnType<MessageStore['listRepayments']>>;
  parts: Awaited<ReturnType<MessageStore['listRepaymentParts']>>;
  /** Every giver-day share with paid and open parts, in schedule order. */
  shares: ShareState[];
  /** Due, unpaid shares: oldest day first, then schedule order. */
  due: ShareState[];
  guard: ReplacedBillGuard;
}

/** What one request knows about bills that pay a wallet their giver has replaced. */
interface ReplacedBillGuard {
  /** Ids of those invoice attempts. */
  attemptIds: ReadonlySet<string>;
  /** Payment hashes stored as unpaid after expiry ({@link confirmReplacedBills}). */
  unpaid: ReadonlySet<string | null>;
}

/**
 * Time after the expiry of an old bill in which it still counts as open. A
 * bill is stored with the time its request began, a little before the invoice
 * was made, and a Lightning payment sent just before expiry can settle after it.
 */
const REPLACED_BILL_EXPIRY_MARGIN_MS = 10 * 60_000;

/** Most old bills one pay request asks about; shares beyond it stay held for this request. */
const REPLACED_BILLS_ASKED_MAX = 60;

/** Most time one pay request spends on questions about old bills, all of them together. */
const REPLACED_BILLS_DEADLINE_MS = 6_000;

/** Abort one question about an old bill after this many milliseconds. */
const REPLACED_BILL_TIMEOUT_MS = 3_000;

/** Old bills the LNURL server is asked about at the same time. */
const REPLACED_BILL_VERIFY_BATCH = 10;

/** Account rows of givers already read in one request, over all its credits. */
interface GiverReads {
  /** Account id → its account, or undefined when there is none. */
  accounts: Map<string, Account | undefined>;
  /** Account id → newest `previous_wallet.replaced_at` (epoch ms), 0 without one. */
  lastReplacedAt: Map<string, number>;
}

/** Nothing read yet. */
function newGiverReads(): GiverReads {
  return { accounts: new Map(), lastReplacedAt: new Map() };
}

/**
 * The account of one giver, read at most once per {@link GiverReads}.
 *
 * @param deps - Auth store.
 * @param reads - What the request has read already.
 * @param accountId - Giver account id.
 * @returns The account, or undefined when there is none.
 */
async function readGiver(
  deps: RepaymentDeps,
  reads: GiverReads,
  accountId: string,
): Promise<Account | undefined> {
  if (!reads.accounts.has(accountId)) {
    reads.accounts.set(accountId, await deps.authStore.getAccount(accountId));
  }
  return reads.accounts.get(accountId);
}

/**
 * The repayment bills that pay a wallet their giver has replaced since.
 *
 * A bill with a Spark invoice names the wallet key itself
 * (`spark_invoice.receiver_pubkey`), so it is compared with the giver's
 * current key. A bill of the LNURL server without a Spark invoice belongs to
 * a replaced wallet when a `previous_wallet` row of the giver was replaced at
 * or after the bill was issued. A bill of any other address is left to the
 * address check of the pay routes, and a bill of an account without a share
 * in the schedule is no bill of a share.
 *
 * @param deps - Auth store, and the optional LNURL server and stored Spark invoices.
 * @param attempts - Invoice attempts of one credit.
 * @param giverIds - Accounts with a share in the schedule.
 * @param reads - Giver accounts the request has read already.
 * @returns The replaced bills, and which of them are stored as unpaid.
 */
async function replacedBillGuard(
  deps: RepaymentDeps,
  attempts: readonly MessageInvoiceAttempt[],
  giverIds: { has(accountId: string): boolean },
  reads: GiverReads,
): Promise<ReplacedBillGuard> {
  const attemptIds = new Set<string>();
  const unpaid = new Set(
    attempts
      .filter((attempt) => attempt.result === 'replaced_bill_unpaid')
      .map((attempt) => attempt.paymentHash),
  );
  const guard: ReplacedBillGuard = { attemptIds, unpaid };
  const bills = attempts.filter(
    (attempt) =>
      attempt.result === 'ok' &&
      attempt.pr !== null &&
      giverIds.has(parseRepaymentDescription(attempt.description)?.recipientAccountId ?? ''),
  );
  if (deps.lnurlServer === undefined || bills.length === 0) {
    return guard;
  }
  const ownAddress = `@${deps.lnurlServer.host}`;
  const sparkRows =
    deps.storedSparkInvoices === undefined
      ? []
      : await deps.storedSparkInvoices.listByPaymentHashes(
          bills.flatMap((bill) => (bill.paymentHash === null ? [] : [bill.paymentHash])),
        );
  const billedKeys = new Map<string | null, string>(
    sparkRows.map((row) => [row.paymentHash, row.receiverPubkey]),
  );
  const { lastReplacedAt } = reads;
  for (const bill of bills) {
    const giverId = bill.authorAccountId;
    const billedKey = billedKeys.get(bill.paymentHash);
    if (billedKey !== undefined) {
      if ((await readGiver(deps, reads, giverId))?.sparkPubkey !== billedKey) {
        attemptIds.add(bill.id);
      }
      continue;
    }
    if (bill.lightningAddress?.toLowerCase().endsWith(ownAddress) !== true) {
      continue;
    }
    if (!lastReplacedAt.has(giverId)) {
      const wallets = await deps.authStore.listPreviousWallets(giverId);
      lastReplacedAt.set(giverId, Math.max(0, ...wallets.map((wallet) => wallet.replacedAt)));
    }
    if ((lastReplacedAt.get(giverId) as number) >= bill.createdAt.getTime()) {
      attemptIds.add(bill.id);
    }
  }
  return guard;
}

/** What the LNURL server says about an old bill; `failed` is no answer at all. */
type OldBillAnswer = 'unpaid' | 'unclear' | 'failed';

/**
 * Ask the LNURL server about one old bill (LUD-21 `/verify`), read strictly:
 * a new bill follows only from an explicit "not settled".
 *
 * `verifyLightningPayment` reads every 200 JSON body without `settled: true`
 * as open, which is safe for a watch that asks again but not here.
 *
 * @param lnurlServer - LNURL server configuration.
 * @param fetchImpl - Fetch for the LNURL server.
 * @param paymentHash - BOLT11 payment hash of the bill.
 * @param timeoutMs - Abort after this many milliseconds.
 * @returns `unpaid` for a 200 JSON object with `settled: false` that is no
 *   `ERROR`; `failed` when the server did not answer or answered 5xx;
 *   `unclear` for everything else, also the 404 of a hash it does not know.
 */
async function askOldBill(
  lnurlServer: LnurlServerConfig,
  fetchImpl: FetchFn,
  paymentHash: string,
  timeoutMs: number,
): Promise<OldBillAnswer> {
  const result = await callLnurlServer(lnurlServer, fetchImpl, {
    method: 'GET',
    segments: ['verify', paymentHash],
    timeoutMs,
  });
  if (!result.ok || result.status >= 500) {
    return 'failed';
  }
  if (result.status !== 200) {
    return 'unclear';
  }
  try {
    const body = JSON.parse(result.body) as { status?: unknown; settled?: unknown } | null;
    return body?.settled === false && body.status !== 'ERROR' ? 'unpaid' : 'unclear';
  } catch {
    return 'unclear';
  }
}

/**
 * Whether a bill for a replaced wallet is still payable: until its BOLT11
 * expiry and {@link REPLACED_BILL_EXPIRY_MARGIN_MS} have passed.
 *
 * @param bill - Successful invoice attempt.
 * @param nowMs - Clock.
 * @returns `false` once the margin after expiry has passed.
 */
function replacedBillOpen(bill: MessageInvoiceAttempt, nowMs: number): boolean {
  return invoiceStillOpen(
    bill.pr as string,
    bill.createdAt.getTime() + REPLACED_BILL_EXPIRY_MARGIN_MS,
    nowMs,
  );
}

/**
 * Ask which expired bills for a replaced wallet are known to be unpaid.
 *
 * A bill is known to be unpaid only when the Spark coordinator reports its
 * Spark invoice, if it has one, `not_found` or `returned` and the LNURL server
 * answers explicitly that its Lightning invoice has not settled
 * ({@link askOldBill}). No answer, an answer that does not say so, `pending`,
 * `finalized`, and every other status mean it may be paid, and so does a stored
 * Spark invoice that cannot be asked about because no coordinator URL is
 * configured.
 * A `finalized` Spark invoice of an open `spark_invoice` row is put back into
 * the watch window of the Spark invoice worker (`created_at` moves to now),
 * which credits it. All questions together end within
 * {@link REPLACED_BILLS_DEADLINE_MS}, and after a batch without any answer the
 * LNURL server is not asked again.
 *
 * @param deps - LNURL server, stored Spark invoices, coordinator URL, and clock.
 * @param fetchImpl - Fetch for the LNURL server and the coordinator.
 * @param hashes - Payment hashes of the bills, at most {@link REPLACED_BILLS_ASKED_MAX}.
 * @returns The hashes known to be unpaid.
 */
async function askReplacedBills(
  deps: RepaymentDeps,
  fetchImpl: FetchFn,
  hashes: readonly string[],
): Promise<Set<string>> {
  const endMs = deps.now() + REPLACED_BILLS_DEADLINE_MS;
  const store = deps.storedSparkInvoices;
  const operatorUrl = deps.sparkOperatorUrl;
  const rows = store === undefined ? [] : await store.listByPaymentHashes(hashes);
  // At most REPLACED_BILLS_ASKED_MAX rows, which one coordinator query takes.
  const result =
    operatorUrl === undefined || rows.length === 0
      ? null
      : await querySparkInvoices(
          operatorUrl,
          fetchImpl,
          rows.map((row) => row.invoice),
          REPLACED_BILL_TIMEOUT_MS,
        );
  const statuses = new Map<string, SparkInvoiceStatus>(
    result?.ok === true ? result.invoices.map((state) => [state.invoice, state.status]) : [],
  );
  const maybePaid = new Set<string>();
  for (const row of rows) {
    const status = statuses.get(row.invoice);
    if (status !== 'not_found' && status !== 'returned') {
      maybePaid.add(row.paymentHash);
    }
    if (status === 'finalized') {
      await store?.issue({ ...row, createdAt: new Date(deps.now()) });
    }
  }
  const unpaid = new Set<string>();
  const left = hashes.filter((hash) => !maybePaid.has(hash));
  for (let i = 0; i < left.length; i += REPLACED_BILL_VERIFY_BATCH) {
    const timeoutMs = Math.min(REPLACED_BILL_TIMEOUT_MS, endMs - deps.now());
    if (timeoutMs <= 0) {
      break;
    }
    const batch = left.slice(i, i + REPLACED_BILL_VERIFY_BATCH);
    const answers = await Promise.all(
      // Only bills of a configured LNURL server are in the guard.
      batch.map((hash) =>
        askOldBill(deps.lnurlServer as LnurlServerConfig, fetchImpl, hash, timeoutMs),
      ),
    );
    batch.forEach((hash, index) => {
      if (answers[index] === 'unpaid') {
        unpaid.add(hash);
      }
    });
    if (answers.every((answer) => answer === 'failed')) {
      break;
    }
  }
  return unpaid;
}

/**
 * Before the message lock: ask about the expired bills for a replaced wallet
 * that stand in the way of a pay request, and store every one that is known to
 * be unpaid, so no request asks about it again.
 *
 * What is stored is one `message_invoice` row per bill with
 * `result = 'replaced_bill_unpaid'`, the bill's payment hash and description,
 * and no `pr`. The bill's own `ok` row and its open `spark_invoice` row stay as
 * they are, so the Spark invoice worker can still credit a late payment of it.
 * The locked part of the request reads the stored rows and asks nobody. Asking
 * without the lock is safe, because only bills past their expiry are asked
 * about; a bill that became a replaced one meanwhile has no such row and holds
 * its share. The rows are inserted under the message lock after the stored ones
 * are read again, so requests that asked at the same time store one row per
 * bill.
 *
 * @param deps - Same as the pay routes.
 * @param row - Credit note the caller may repay.
 * @param sharesOf - The unpaid shares the request can bill, from the current plan.
 * @returns Resolves when the answers are stored. A failed insert is logged and
 *   leaves the shares held for this request.
 */
async function confirmReplacedBills(
  deps: RepaymentDeps,
  row: MessageRow,
  sharesOf: (plan: DuePlan) => readonly ShareState[],
): Promise<void> {
  if (!(row.goalFundedAt instanceof Date)) {
    return;
  }
  const fetchImpl: FetchFn = deps.fetchImpl ?? fetch;
  const nowMs = deps.now();
  const attempts = await deps.store.listInvoiceAttemptsForMessage(row.id);
  const known = await replacedBillGuard(
    deps,
    attempts,
    { has: (accountId) => accountId !== '' },
    newGiverReads(),
  );
  const askable = (bill: MessageInvoiceAttempt): boolean =>
    bill.paymentHash !== null &&
    !known.unpaid.has(bill.paymentHash) &&
    !replacedBillOpen(bill, nowMs);
  // The plan costs more reads, so it is made only when there is a bill to ask about.
  if (!attempts.some((attempt) => known.attemptIds.has(attempt.id) && askable(attempt))) {
    return;
  }
  const plan = await duePlan(deps, row, nowMs);
  if (plan === 'unavailable') {
    return;
  }
  const bills = new Map(
    sharesOf(plan)
      .flatMap((share) => share.replacedBills)
      .filter(askable)
      .slice(0, REPLACED_BILLS_ASKED_MAX)
      .map((bill) => [bill.paymentHash as string, bill]),
  );
  const unpaid = await askReplacedBills(deps, fetchImpl, [...bills.keys()]);
  if (unpaid.size === 0) {
    return;
  }
  try {
    await deps.store.withMessageLock(row.id, async (locked) => {
      const stored = new Set(
        (await locked.listInvoiceAttemptsForMessage(row.id))
          .filter((attempt) => attempt.result === 'replaced_bill_unpaid')
          .map((attempt) => attempt.paymentHash),
      );
      for (const [hash, bill] of bills) {
        if (unpaid.has(hash) && !stored.has(hash)) {
          await locked.recordInvoiceAttempt({
            ...bill,
            id: crypto.randomUUID(),
            createdAt: new Date(deps.now()),
            result: 'replaced_bill_unpaid',
            pr: null,
            zapRequest: null,
            descriptionHash: null,
            isNip57Invoice: false,
            lnurlResponse: null,
          });
        }
      }
    });
  } catch {
    logEvent('message.invoice.record_failed');
  }
}

/**
 * Whether bills for a replaced wallet hold their share: one is still payable,
 * or it expired and is not stored as unpaid. A bill whose payment hash is
 * unknown cannot be asked about; it holds its share only until it expired.
 *
 * @param guard - Guard of the request.
 * @param bills - The replaced bills of one or more shares.
 * @param nowMs - Clock.
 * @returns `true` when no new bill may be made.
 */
function replacedBillsHold(
  guard: ReplacedBillGuard,
  bills: readonly MessageInvoiceAttempt[],
  nowMs: number,
): boolean {
  return bills.some(
    (bill) =>
      replacedBillOpen(bill, nowMs) ||
      (bill.paymentHash !== null && !guard.unpaid.has(bill.paymentHash)),
  );
}

/** Already-read settlement data used to build one consistent due plan. */
interface DuePlanSnapshot {
  owed: Exclude<Awaited<ReturnType<typeof creditOwed>>['owed'], 'unavailable'>;
  paid: Awaited<ReturnType<MessageStore['listRepayments']>>;
  parts: Awaited<ReturnType<MessageStore['listRepaymentParts']>>;
}

/** Check one parsed repayment invoice against its exact settlement identity. */
function isClaimOnlyRepaymentAttempt(
  store: MessageStore,
  attempt: MessageInvoiceAttempt,
  whole: NonNullable<ReturnType<typeof parseRepaymentDescription>>,
  part: ReturnType<typeof parseRepaymentPartDescription>,
): Promise<boolean> {
  return store.isClaimOnlyRepaymentInvoice(
    attempt.paymentHash,
    part === null
      ? {
          kind: 'legacy',
          messageId: attempt.messageId,
          dayIndex: whole.dayIndex,
          recipientAccountId: attempt.authorAccountId,
        }
      : {
          kind: 'part',
          messageId: attempt.messageId,
          dayIndex: part.dayIndex,
          recipientAccountId: attempt.authorAccountId,
          partIndex: part.partIndex,
          units: part.units,
          sats: attempt.amountSats,
        },
  );
}

/**
 * Since when each account can receive (`receivingAddress(...) !== null`).
 *
 * @param deps - Auth store and the optional LNURL server.
 * @param accountIds - Accounts to check; repeats are read once.
 * @param reads - Giver accounts the request has read already.
 * @returns Account id → `sparkPubkeyVerifiedAt`, or null when it cannot receive.
 */
async function receiverMap(
  deps: RepaymentDeps,
  accountIds: readonly string[],
  reads: GiverReads,
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  for (const id of accountIds) {
    if (!result.has(id)) {
      const account = await readGiver(deps, reads, id);
      result.set(
        id,
        account === undefined || receivingAddress(account, deps.lnurlServer) === null
          ? null
          : (account.sparkPubkeyVerifiedAt as number),
      );
    }
  }
  return result;
}

/**
 * Due, unpaid shares of a funded credit, with settled parts and open bills.
 *
 * Open bills never reserve a share twice: they are read from successful
 * invoice attempts by description and kept while still payable. A claimed
 * invoice without its exact settlement row stays reserved after expiry. A
 * bill for a wallet the giver has replaced is no open bill: the share is
 * billed for the current wallet once the old bill expired and is known to be
 * unpaid.
 *
 * @param deps - Store, auth, and the optional LNURL server and stored Spark invoices.
 * @param row - Funded credit note.
 * @param nowMs - Clock.
 * @param snapshot - Optional already-read debt and settlement rows.
 * @param reads - Giver accounts the request has read already (default: none).
 * @returns The plan, or `unavailable` when the debt cannot be computed.
 */
function duePlan(
  deps: RepaymentDeps,
  row: MessageRow,
  nowMs: number,
  snapshot: DuePlanSnapshot,
  reads?: GiverReads,
): Promise<DuePlan>;
function duePlan(
  deps: RepaymentDeps,
  row: MessageRow,
  nowMs: number,
  snapshot?: undefined,
  reads?: GiverReads,
): Promise<DuePlan | 'unavailable'>;
async function duePlan(
  deps: RepaymentDeps,
  row: MessageRow,
  nowMs: number,
  snapshot?: DuePlanSnapshot,
  reads: GiverReads = newGiverReads(),
): Promise<DuePlan | 'unavailable'> {
  const termDays = row.goalTermDays as number;
  const fundedAt = row.goalFundedAt as Date;
  const daysDue = dueDayCount(fundedAt.getTime(), nowMs, termDays);
  const paid = snapshot?.paid ?? (await deps.store.listRepayments(row.id));
  const parts = snapshot?.parts ?? (await deps.store.listRepaymentParts(row.id));
  const owed = snapshot?.owed ?? (await creditOwed(deps, row)).owed;
  if (owed === 'unavailable') {
    return 'unavailable';
  }
  const schedule = repaymentSchedule(termDays, owed);
  const invoiceAttempts = await deps.store.listInvoiceAttemptsForMessage(row.id);
  const receivers = await receiverMap(
    deps,
    schedule.map((slice) => slice.accountId),
    reads,
  );
  const guard = await replacedBillGuard(deps, invoiceAttempts, receivers, reads);
  const sharesWithParts = new Set(
    parts.map((part) => `${part.dayIndex}:${part.recipientAccountId}`),
  );
  const settled = new Set(
    paid
      .filter((item) => !sharesWithParts.has(`${item.dayIndex}:${item.recipientAccountId}`))
      .map((item) => `${item.dayIndex}:${item.recipientAccountId}`),
  );
  const paidByShare = new Map<string, bigint>();
  const partsByShare = new Map<string, SharePart[]>();
  for (const part of parts) {
    const key = `${part.dayIndex}:${part.recipientAccountId}`;
    paidByShare.set(key, (paidByShare.get(key) ?? 0n) + part.units);
    const list = partsByShare.get(key) ?? [];
    list.push({ partIndex: part.partIndex, units: part.units });
    partsByShare.set(key, list);
  }
  const startMs = repaymentStartMs(fundedAt.getTime());
  const shares: ShareState[] = [];
  for (const slice of schedule) {
    const key = `${slice.dayIndex}:${slice.accountId}`;
    const since = receivers.get(slice.accountId) as number | null;
    const sharePaid = settled.has(key);
    const settledUnits = sharePaid ? slice.units : (paidByShare.get(key) ?? 0n);
    const paidParts = partsByShare.get(key) ?? [];
    const openParts: OpenSharePart[] = [];
    const replacedBills: MessageInvoiceAttempt[] = [];
    let legacyOpen = false;
    let reserved = settledUnits;
    for (const attempt of invoiceAttempts) {
      if (attempt.result !== 'ok' || attempt.pr === null) {
        continue;
      }
      const whole = parseRepaymentDescription(attempt.description);
      const part = parseRepaymentPartDescription(attempt.description);
      const parsed = part ?? whole;
      if (
        parsed === null ||
        parsed.dayIndex !== slice.dayIndex ||
        parsed.recipientAccountId !== slice.accountId
      ) {
        continue;
      }
      const claimOnly = await isClaimOnlyRepaymentAttempt(deps.store, attempt, parsed, part);
      const claimed =
        attempt.paymentHash !== null &&
        (await deps.store.zapPaymentReceiptId(attempt.paymentHash)) !== undefined;
      if (claimed && !claimOnly) {
        continue;
      }
      if (!claimOnly && guard.attemptIds.has(attempt.id)) {
        replacedBills.push(attempt);
        continue;
      }
      if (!claimOnly && !invoiceStillOpen(attempt.pr, attempt.createdAt.getTime(), nowMs)) {
        continue;
      }
      if (claimOnly) {
        legacyOpen = true;
      }
      if (part === null && settledUnits > 0n) {
        // The old full-share bill is still payable, so it blocks every new
        // remainder bill until it expires. Reusing it would overpay the share.
        legacyOpen = true;
        continue;
      }
      if (
        part !== null &&
        paidParts.some((paidPart) => paidPart.partIndex === part.partIndex) &&
        !claimOnly
      ) {
        continue;
      }
      const units = part === null ? slice.units : part.units;
      const left = slice.units > reserved ? slice.units - reserved : 0n;
      if (left <= 0n) {
        break;
      }
      if (units > left) {
        legacyOpen = true;
        continue;
      }
      openParts.push({
        dayIndex: slice.dayIndex,
        accountId: slice.accountId,
        partIndex: part?.partIndex ?? 0,
        units,
        open: true,
        description: attempt.description as string,
        amountSats: attempt.amountSats,
      });
      reserved += units;
    }
    openParts.sort((a, b) => a.partIndex - b.partIndex);
    shares.push({
      dayIndex: slice.dayIndex,
      accountId: slice.accountId,
      units: slice.units,
      paidUnits: settledUnits,
      parts: paidParts,
      openParts,
      legacyOpen,
      nextPartIndex: nextRepaymentPartIndex(
        slice.dayIndex,
        [slice.accountId],
        parts,
        invoiceAttempts,
      ),
      replacedBills,
      replacedBillOpen: replacedBills.some((bill) => replacedBillOpen(bill, nowMs)),
      canReceive: since !== null,
      excused: since === null || slice.dayIndex < Math.floor((since - startMs) / 86_400_000),
    });
  }
  const due = shares.filter((share) => share.dayIndex < daysDue && share.paidUnits < share.units);
  let daysPaid = 0;
  while (
    daysPaid < daysDue &&
    !due.some((share) => share.dayIndex === daysPaid && !share.excused)
  ) {
    daysPaid += 1;
  }
  return { daysDue, daysPaid, schedule, paid, parts, shares, due, guard };
}

/**
 * The deps with the spot store read at most once, so every figure of one
 * response is priced at the same quote.
 *
 * @param deps - Deps with an optional spot store.
 * @returns The same deps, the spot read memoized.
 */
function withOneRate<D extends Pick<RepaymentDeps, 'fxSpot'>>(deps: D): D {
  const store = deps.fxSpot;
  if (store === undefined) {
    return deps;
  }
  let quote: Promise<FxSpotQuote | null> | undefined;
  return {
    ...deps,
    fxSpot: {
      latest: () => {
        quote ??= store.latest();
        return quote;
      },
    },
  };
}

/**
 * Prices shares of one credit in sats: a bitcoin share is its units, a fiat
 * share is priced at the rate the pay route uses now. The rate is read once.
 *
 * @param deps - Optional spot store.
 * @param row - Credit note.
 * @returns Units → sats, or null when a fiat share has no rate.
 */
async function sharePricer(
  deps: RepaymentDeps,
  row: MessageRow,
): Promise<(units: bigint) => number | null> {
  if (!isFiatCredit(row)) {
    return (units) => Number(units);
  }
  const quote = deps.fxSpot === undefined ? null : await deps.fxSpot.latest();
  return (units) => fiatToSats(Number(units) / 100, quote, row.goalCurrency as GoalFiatCode);
}

/**
 * Plan lines for one credit, from the same paid rows the public ledger uses.
 * A legacy full-share marker has no `paidUnits`. A part carries its units.
 *
 * @param row - Credit note.
 * @param nowMs - Clock.
 * @param owed - Units each payer owes.
 * @param paid - Legacy full-share markers.
 * @param parts - Settled partial payments.
 * @returns One ledger line per non-zero share.
 */
function creditLedgerLines(
  row: MessageRow,
  nowMs: number,
  owed: readonly { accountId: string; units: bigint }[],
  paid: readonly { dayIndex: number; recipientAccountId: string }[],
  parts: readonly { dayIndex: number; recipientAccountId: string; units: bigint }[],
): RepaymentLedgerLine[] {
  const fundedAt = row.goalFundedAt instanceof Date ? row.goalFundedAt : null;
  const partKeys = new Set(parts.map((part) => `${part.dayIndex}:${part.recipientAccountId}`));
  const ledgerPaid = [
    ...paid
      .filter((item) => !partKeys.has(`${item.dayIndex}:${item.recipientAccountId}`))
      .map((item) => ({
        dayIndex: item.dayIndex,
        accountId: item.recipientAccountId,
      })),
    ...parts.map((part) => ({
      dayIndex: part.dayIndex,
      accountId: part.recipientAccountId,
      paidUnits: part.units,
    })),
  ];
  return repaymentLedger(
    row.goalTermDays as number,
    owed,
    ledgerPaid,
    fundedAt === null ? null : fundedAt.getTime(),
    nowMs,
  );
}

/**
 * Public ledger of one credit: who gave what, and each Lightning repayment.
 *
 * @param routeDeps - Store, auth, clock, and spot store.
 * @param c - Request. No session is required.
 * @returns The givers and the plan, or an error.
 */
export async function repaymentStatus(routeDeps: RepaymentDeps, c: Context): Promise<Response> {
  const deps = withOneRate(routeDeps);
  const row = await readableCredit(deps, c);
  if (row instanceof Response) {
    return row;
  }
  const nowMs = deps.now();
  const { payers, unassignedSats, owed } = await creditOwed(deps, row);
  if (owed === 'unavailable') {
    return c.json({ error: 'Ask amount is unavailable' }, 503);
  }
  const paid = await deps.store.listRepayments(row.id);
  const parts = await deps.store.listRepaymentParts(row.id);
  const fundedAt = row.goalFundedAt instanceof Date ? row.goalFundedAt : null;
  const partKeys = new Set(parts.map((part) => `${part.dayIndex}:${part.recipientAccountId}`));
  const lines = creditLedgerLines(row, nowMs, owed, paid, parts);
  const names = new Map<string, { name: string; username: string | null; canReceive: boolean }>();
  const reads = newGiverReads();
  for (const payer of payers) {
    names.set(payer.accountId, await publicGiver(deps, payer.accountId, reads));
  }
  const owedById = new Map(owed.map((payer) => [payer.accountId, payer.units]));
  const fiat = isFiatCredit(row);
  const paidSats = new Map<string, number>();
  for (const item of paid) {
    const key = `${item.dayIndex}:${item.recipientAccountId}`;
    if (!partKeys.has(key)) {
      paidSats.set(key, (paidSats.get(key) ?? 0) + item.dueSats);
    }
  }
  for (const part of parts) {
    const key = `${part.dayIndex}:${part.recipientAccountId}`;
    paidSats.set(key, (paidSats.get(key) ?? 0) + part.sats);
  }
  let daysDue = 0;
  let daysPaid = 0;
  let next: { dayIndex: number; sats: number; recipientAccountId: string } | null = null;
  let price: Awaited<ReturnType<typeof sharePricer>> | null = null;
  let dueShares = new Map<string, ShareState>();
  if (fundedAt !== null) {
    const plan = await duePlan(deps, row, nowMs, { owed, paid, parts }, reads);
    dueShares = new Map(
      plan.due.map((share) => [`${share.dayIndex}:${share.accountId}`, share] as const),
    );
    price =
      plan.due.length > 0 ? await invoicePartsPricer(deps, row, unpaidSharesParts(plan.due)) : null;
    if (plan.due.length > 0 && price === null) {
      return c.json({ error: 'Ask amount is unavailable' }, 503);
    }
    daysDue = plan.daysDue;
    daysPaid = plan.daysPaid;
    const nextShareState = plan.due.find(
      (share) => share.canReceive && share.paidUnits < share.units,
    );
    if (nextShareState !== undefined) {
      const nextPrice = price as Awaited<ReturnType<typeof sharePricer>>;
      next = {
        dayIndex: nextShareState.dayIndex,
        sats: pricedSum(nextPrice, unpaidShareParts(nextShareState)) as number,
        recipientAccountId: nextShareState.accountId,
      };
    }
  }
  const waits = (line: (typeof lines)[number]): boolean =>
    line.status === 'due' && !(names.get(line.accountId) as { canReceive: boolean }).canReceive;
  return c.json(
    {
      currency: fiat ? row.goalCurrency : 'BTC',
      fundedAt: fundedAt === null ? null : fundedAt.toISOString(),
      closedAt: row.goalClosedAt instanceof Date ? row.goalClosedAt.toISOString() : null,
      startsOn: fundedAt === null ? null : repaymentDueDate(fundedAt.getTime(), 0),
      termDays: row.goalTermDays,
      daysDue,
      daysPaid,
      waitingShares: lines.filter(waits).length,
      unassignedSats,
      givers: payers.map((payer) => {
        const identity = names.get(payer.accountId) as {
          name: string;
          username: string | null;
          canReceive: boolean;
        };
        /* v8 ignore next -- every listed payer is in the debt map; a miss is zero */
        const units = owedById.get(payer.accountId) ?? 0n;
        return {
          accountId: payer.accountId,
          name: identity.name,
          username: identity.username,
          givenSats: payer.sats,
          givenAmount: fiat ? formatCents(units) : null,
          canReceive: identity.canReceive,
        };
      }),
      repayments: lines.map((line) => {
        const identity = names.get(line.accountId) as { name: string; username: string | null };
        const paidForLine = paidSats.get(`${line.dayIndex}:${line.accountId}`) ?? 0;
        const remainder = line.units - line.paidUnits;
        return {
          dayIndex: line.dayIndex,
          dueOn: line.dueOn,
          accountId: line.accountId,
          name: identity.name,
          username: identity.username,
          amount: fiat ? formatCents(line.units) : null,
          sats: fiat ? (line.status === 'paid' ? paidForLine : null) : Number(line.units),
          paidSats: paidForLine,
          paidAmount: fiat ? formatCents(line.paidUnits) : null,
          status: line.status,
          waiting: waits(line),
          via: 'lightning',
          dueSats:
            line.status === 'due' && price !== null && remainder > 0n
              ? pricedSum(
                  price,
                  unpaidShareParts(
                    dueShares.get(`${line.dayIndex}:${line.accountId}`) as ShareState,
                  ),
                )
              : null,
        };
      }),
      next,
    },
    200,
  );
}

async function publicGiver(
  deps: RepaymentDeps,
  accountId: string,
  reads: GiverReads = newGiverReads(),
): Promise<{ name: string; username: string | null; canReceive: boolean }> {
  const account = await readGiver(deps, reads, accountId);
  if (account === undefined) {
    return { name: '', username: null, canReceive: false };
  }
  return {
    name: account.name ?? '',
    username: account.username ?? null,
    canReceive: receivingAddress(account, deps.lnurlServer) !== null,
  };
}

async function readableCredit(deps: RepaymentDeps, c: Context): Promise<Response | MessageRow> {
  const id = c.req.param('id') as string;
  if (!MESSAGE_ID_RE.test(id)) {
    return c.json({ error: 'Not found' }, 404);
  }
  const row = await deps.store.getById(id);
  if (
    row === undefined ||
    row.deletedAt !== null ||
    row.goalRepayable !== true ||
    row.goalTermDays === null ||
    /* v8 ignore next -- copyRow stores null, never undefined */
    row.goalTermDays === undefined
  ) {
    return c.json({ error: 'Not found' }, 404);
  }
  return row;
}

/** Re-read and authorize a credit after its message lock has been acquired. */
async function lockedCredit(
  store: MessageStore,
  opened: { account: Account; row: MessageRow },
  allowCollecting = false,
): Promise<MessageRow | undefined> {
  const row = await store.getById(opened.row.id);
  if (
    row === undefined ||
    row.deletedAt !== null ||
    row.goalRepayable !== true ||
    row.goalTermDays === null ||
    /* v8 ignore next -- copyRow stores null, never undefined */
    row.goalTermDays === undefined ||
    (!allowCollecting &&
      (row.goalFundedAt === null ||
        /* v8 ignore next -- copyRow stores null, never undefined */
        row.goalFundedAt === undefined)) ||
    row.accountId !== opened.account.id
  ) {
    return undefined;
  }
  return row;
}

/** A bill for one share, or the error the pay route answers. */
type RepaymentBill =
  | { ok: true; pr: string; amountSats: number; sparkInvoice: string | null }
  | {
      ok: false;
      status: 400 | 409 | 429 | 503;
      body: { error: string; code?: typeof CANNOT_RECEIVE };
      /** An old bill for a replaced wallet of the giver may be paid; only this share waits. */
      replacedBillOpen?: true;
    };

/**
 * Mint or reuse a bill while the common message lock is held. A bill for a
 * wallet the giver has replaced is never handed out again, and no bill is
 * returned for its share while it holds the share ({@link replacedBillsHold}).
 * Which bills those are is decided here from the recipient read under the lock,
 * because the giver can have replaced the wallet since the plan was made.
 */
async function repaymentBillLocked(
  deps: RepaymentDeps,
  opened: { account: Account; row: MessageRow; nowMs: number },
  share: {
    dayIndex: number;
    accountId: string;
    shareUnits: bigint;
    sats: number;
    description: string;
  },
  mayMint: () => boolean,
): Promise<RepaymentBill> {
  if (opened.row.eventId === null || opened.row.eventId === '') {
    return { ok: false, status: 400, body: { error: 'This message cannot be paid yet' } };
  }
  const recipient = await deps.authStore.getAccount(share.accountId);
  const receiving = recipient === undefined ? null : receivingAddress(recipient, deps.lnurlServer);
  if (recipient === undefined || receiving === null) {
    return {
      ok: false,
      status: 400,
      body: { error: 'A giver has no Lightning address', code: CANNOT_RECEIVE },
    };
  }
  const address = receiving.address;
  const recipientPubkey = await deps.authStore.getNostrPublicKey(recipient.id);
  if (recipientPubkey === undefined) {
    return { ok: false, status: 400, body: { error: 'A giver has no Lightning address' } };
  }
  const kek = deps.nostrKek;
  if (kek === undefined) {
    return { ok: false, status: 503, body: { error: 'Messages are unavailable' } };
  }
  const amountMsat = share.sats * 1000;
  const description = share.description;
  const requestedPart = parseRepaymentPartDescription(description);
  const paidParts = (await deps.store.listRepaymentParts(opened.row.id)).filter(
    (part) => part.dayIndex === share.dayIndex && part.recipientAccountId === share.accountId,
  );
  const paidUnits = paidParts.reduce((sum, part) => sum + part.units, 0n);
  const legacyPaid = (await deps.store.listRepayments(opened.row.id)).some(
    (paid) =>
      paid.dayIndex === share.dayIndex &&
      paid.recipientAccountId === share.accountId &&
      paidParts.length === 0,
  );
  const attempts = await deps.store.listInvoiceAttemptsForMessage(opened.row.id);
  const reads = newGiverReads();
  reads.accounts.set(recipient.id, recipient);
  const guard = await replacedBillGuard(
    deps,
    attempts.filter(
      (attempt) => parseRepaymentDescription(attempt.description)?.dayIndex === share.dayIndex,
    ),
    { has: (accountId) => accountId === share.accountId },
    reads,
  );
  const openAttempts: Array<{
    attempt: MessageInvoiceAttempt;
    part: ReturnType<typeof parseRepaymentPartDescription>;
    claimOnly: boolean;
  }> = [];
  const replacedBills: MessageInvoiceAttempt[] = [];
  for (const attempt of attempts) {
    const parsed = parseRepaymentDescription(attempt.description);
    if (
      attempt.result !== 'ok' ||
      attempt.pr === null ||
      parsed === null ||
      parsed.dayIndex !== share.dayIndex ||
      parsed.recipientAccountId !== share.accountId
    ) {
      continue;
    }
    const part = parseRepaymentPartDescription(attempt.description);
    const claimOnly = await isClaimOnlyRepaymentAttempt(deps.store, attempt, parsed, part);
    const claimed =
      attempt.paymentHash !== null &&
      (await deps.store.zapPaymentReceiptId(attempt.paymentHash)) !== undefined;
    if (claimed && !claimOnly) {
      continue;
    }
    if (!claimOnly && guard.attemptIds.has(attempt.id)) {
      replacedBills.push(attempt);
      continue;
    }
    if (!claimOnly && !invoiceStillOpen(attempt.pr, attempt.createdAt.getTime(), opened.nowMs)) {
      continue;
    }
    openAttempts.push({
      attempt,
      part,
      claimOnly,
    });
  }
  if (openAttempts.some((item) => item.claimOnly)) {
    return { ok: false, status: 409, body: { error: 'A payment for this share is still open' } };
  }
  // Before the part checks: a bill that became a replaced one after planning
  // makes the planned part stale, and only its share waits.
  if (replacedBillsHold(guard, replacedBills, opened.nowMs)) {
    logEvent('repayment.replaced_wallet_bill.open', { messageId: opened.row.id });
    return {
      ok: false,
      status: 409,
      body: { error: 'A payment for this share is still open' },
      replacedBillOpen: true,
    };
  }
  const outstanding = openAttempts.find(
    (item) => item.attempt.description === description,
  )?.attempt;
  if (requestedPart === null) {
    if (legacyPaid || paidUnits > 0n || openAttempts.some((item) => item.attempt !== outstanding)) {
      return { ok: false, status: 409, body: { error: 'A payment for this share is still open' } };
    }
  } else {
    let reservedUnits = paidUnits;
    const nextPartIndex = nextRepaymentPartIndex(
      share.dayIndex,
      [share.accountId],
      paidParts,
      attempts,
    );
    const immutableParts = new Map<number, { units: bigint; sats: number }>();
    for (const paidPart of paidParts) {
      immutableParts.set(paidPart.partIndex, { units: paidPart.units, sats: paidPart.sats });
    }
    for (const open of openAttempts) {
      const part = open.part;
      const immutable = part === null ? undefined : immutableParts.get(part.partIndex);
      if (
        part === null ||
        part.shareUnits !== share.shareUnits ||
        immutable !== undefined ||
        (!isFiatCredit(opened.row) && open.attempt.amountSats !== Number(part.units))
      ) {
        return {
          ok: false,
          status: 409,
          body: { error: 'A payment for this share is still open' },
        };
      }
      immutableParts.set(part.partIndex, { units: part.units, sats: open.attempt.amountSats });
      reservedUnits += part.units;
    }
    if (
      legacyPaid ||
      reservedUnits > share.shareUnits ||
      (outstanding === undefined &&
        (requestedPart.partIndex !== nextPartIndex ||
          requestedPart.units > share.shareUnits - reservedUnits))
    ) {
      return { ok: false, status: 409, body: { error: 'A payment for this share is still open' } };
    }
  }
  if (
    outstanding !== undefined &&
    outstanding.pr !== null &&
    invoiceStillOpen(outstanding.pr, outstanding.createdAt.getTime(), opened.nowMs) &&
    outstanding.lightningAddress !== address
  ) {
    // Minted for an earlier receiving address and still payable: a second
    // invoice could pay the same share twice, so wait until it expires.
    return { ok: false, status: 409, body: { error: 'A payment for this share is still open' } };
  }
  if (
    outstanding !== undefined &&
    outstanding.pr !== null &&
    invoiceStillOpen(outstanding.pr, outstanding.createdAt.getTime(), opened.nowMs)
  ) {
    const storedRequest = normalizeSignedEvent(outstanding.zapRequest);
    const sparkInvoice =
      storedRequest === null
        ? null
        : await issueSparkInvoice(deps, receiving, {
            pr: outstanding.pr,
            paymentHash: outstanding.paymentHash,
            prAmountMsat: inspectBolt11(outstanding.pr)?.amountMsat ?? null,
            amountSats: outstanding.amountSats,
            zapRequestJson: serializeZapRequest(storedRequest as unknown as VerifiedEvent),
          });
    return { ok: true, pr: outstanding.pr, amountSats: outstanding.amountSats, sparkInvoice };
  }
  if (!mayMint()) {
    return { ok: false, status: 429, body: { error: 'Too many payments' } };
  }
  const unsigned = buildZapRequest({
    recipientPubkey,
    eventId: opened.row.eventId,
    amountMsat,
    relays: resolveZapRelays(process.env),
    content: description,
  });
  let signed;
  try {
    await ensureAccountNostrKey(deps.authStore, opened.account.id, kek);
    signed = await signEventForAccount(deps.authStore, opened.account.id, kek, unsigned);
  } catch {
    logEvent('nostr.sign.failed', { messageId: opened.row.id });
    return { ok: false, status: 503, body: { error: 'Messages are unavailable' } };
  }
  const zapRequestJson = serializeZapRequest(signed);
  const fetchImpl: FetchFn = deps.fetchImpl ?? fetch;
  const zap = await requestZapInvoice({
    address,
    amountMsat,
    zapRequestJson,
    fetchImpl: lnurlServerFetch(deps.lnurlServer, fetchImpl, deps.authStore),
  });
  if (!zap.ok) {
    if (zap.reason === 'noZap') {
      return {
        ok: false,
        status: 400,
        body: {
          error: "The recipient's wallet cannot receive this Bitcoin payment",
          code: CANNOT_RECEIVE,
        },
      };
    }
    return { ok: false, status: 400, body: { error: 'Could not start the Bitcoin payment' } };
  }
  const inspected = inspectBolt11(zap.pr);
  if (!isNip57Invoice(inspected?.descriptionHash ?? null, zapRequestJson)) {
    return {
      ok: false,
      status: 400,
      body: {
        error: "The recipient's wallet cannot receive this Bitcoin payment",
        code: CANNOT_RECEIVE,
      },
    };
  }
  const attempt: MessageInvoiceAttempt = {
    id: crypto.randomUUID(),
    createdAt: new Date(opened.nowMs),
    messageId: opened.row.id,
    payerAccountId: opened.account.id,
    authorAccountId: recipient.id,
    amountSats: share.sats,
    lightningAddress: address,
    zapRequest: signed as unknown as Record<string, unknown>,
    result: 'ok',
    httpStatus: 200,
    pr: zap.pr,
    paymentHash: inspected?.paymentHash ?? null,
    description,
    descriptionHash: inspected?.descriptionHash ?? null,
    isNip57Invoice: true,
    lnurlResponse: zap.lnurlResponse,
    conversationId: null,
    conversationMessageId: null,
    fiatPinned: false,
    amountUsd: null,
    amountChf: null,
    amountEur: null,
    amountPhp: null,
  };
  try {
    await deps.store.recordInvoiceAttempt(attempt);
  } catch {
    logEvent('message.invoice.record_failed');
    return { ok: false, status: 503, body: { error: 'Messages are unavailable' } };
  }
  const sparkInvoice = await issueSparkInvoice(deps, receiving, {
    pr: zap.pr,
    paymentHash: attempt.paymentHash,
    prAmountMsat: inspected?.amountMsat ?? null,
    amountSats: share.sats,
    zapRequestJson,
  });
  return { ok: true, pr: zap.pr, amountSats: share.sats, sparkInvoice };
}

/**
 * The pay routes' answer for a bill error (`Retry-After: 10` on 429).
 *
 * @param c - Request.
 * @param bill - The failed bill.
 * @returns The JSON error.
 */
function billError(c: Context, bill: Extract<RepaymentBill, { ok: false }>): Response {
  if (bill.status === 429) {
    c.header('Retry-After', '10');
  }
  return c.json(bill.body, bill.status);
}

/**
 * With no body, returns a BOLT11 that pays the next giver who can receive their
 * share, plus a Spark invoice when the giver is wallet-backed. With an
 * `{ amount: string }` body, prepays that amount in plan order.
 *
 * @param deps - Store, auth, clock, LNURL fetch, and the optional LNURL server and
 *   Spark invoice store.
 * @param c - Request.
 * @returns The next bill, the requested amount's bills and waiting shares, or an error.
 */
export async function repaymentInvoice(routeDeps: RepaymentDeps, c: Context): Promise<Response> {
  const deps = withOneRate(routeDeps);
  const requestBody = await c.req.text();
  const hasBody = requestBody.trim() !== '';
  let body: unknown = undefined;
  let bodyParsed = true;
  if (hasBody) {
    try {
      body = JSON.parse(requestBody);
    } catch {
      bodyParsed = false;
    }
  }
  const bodyObject =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const hasAmountBody =
    hasBody && (!bodyParsed || bodyObject === null || Object.keys(bodyObject).length > 0);
  const opened = await openCredit(deps, c, hasAmountBody ? { allowCollecting: true } : undefined);
  if (opened instanceof Response) {
    return opened;
  }
  const payGate = requireAction(opened.account, 'forum.pay');
  if (!payGate.ok) {
    return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: payGate.missing }, 409);
  }
  if (hasAmountBody) {
    const amount = bodyObject?.['amount'];
    const fiat = isFiatCredit(opened.row);
    const parsed: PrepayAmount | null = fiat ? fiatPrepayAmount(amount) : btcPrepayAmount(amount);
    if (parsed === null) {
      return c.json({ error: INVALID_AMOUNT_BODY, code: 'invalid_amount' }, 400);
    }
    await confirmReplacedBills(deps, opened.row, (plan) =>
      plan.shares.filter((share) => share.canReceive && share.paidUnits < share.units),
    );
    return deps.store.withMessageLock(opened.row.id, async (locked) => {
      const row = await lockedCredit(locked, opened, true);
      if (row === undefined) {
        return c.json({ error: 'Not found' }, 404);
      }
      opened.row = row;
      opened.nowMs = deps.now();
      return repaymentAmountLocked({ ...deps, store: locked }, c, opened, parsed);
    });
  }
  await confirmReplacedBills(deps, opened.row, (plan) =>
    plan.due.filter((share) => share.canReceive).slice(0, 1),
  );
  return deps.store.withMessageLock(opened.row.id, async (locked) => {
    const row = await lockedCredit(locked, opened);
    if (row === undefined) {
      return c.json({ error: 'Not found' }, 404);
    }
    opened.row = row;
    opened.nowMs = deps.now();
    const lockedDeps = { ...deps, store: locked };
    const next = await nextShare(lockedDeps, row, opened.nowMs);
    if (next.error !== null) {
      return c.json({ error: next.error }, next.status);
    }
    if (next.share === null) {
      return next.waiting
        ? c.json({ error: 'A giver has no Lightning address', code: CANNOT_RECEIVE }, 400)
        : c.json({ error: 'Nothing is due' }, 400);
    }
    const bill = await repaymentBillLocked(lockedDeps, opened, next.share, () =>
      repaymentLimiterOf(deps).allow(opened.account.id, opened.nowMs),
    );
    if (!bill.ok) {
      return billError(c, bill);
    }
    return c.json(
      { pr: bill.pr, amountSats: bill.amountSats, sparkInvoice: bill.sparkInvoice },
      200,
    );
  });
}

/** The open bill or unpaid remainder that a due route may bill for one share. */
function billableSharePart(share: ShareState): {
  units: bigint;
  description: string;
  open?: true;
  amountSats?: number;
} {
  const open = share.openParts[0];
  if (open !== undefined) {
    return open;
  }
  const units = share.units - share.paidUnits;
  return {
    units,
    description:
      units === share.units
        ? repaymentDescription(share.dayIndex, share.accountId)
        : repaymentPartDescription(
            share.dayIndex,
            share.accountId,
            share.nextPartIndex,
            units,
            share.units,
          ),
  };
}

/**
 * Bills for every due, unpaid share whose giver can receive (at most
 * {@link REPAYMENT_BILLS_MAX}), each made as `POST /messages/:id/repayment`
 * makes it, plus the due shares that wait for a giver who cannot receive.
 * A giver whose wallet refuses the zap is tried once per call; their other
 * shares wait too. A share whose old bill pays a wallet the giver has replaced
 * and is open or may be paid is left out of both lists, so the later days stay payable;
 * when that leaves no bill at all the answer is the 409 of an open payment.
 *
 * @param routeDeps - Same as {@link repaymentInvoice}.
 * @param c - Request.
 * @returns `{ bills, waiting }`, or an error.
 */
export async function repaymentDueBills(routeDeps: RepaymentDeps, c: Context): Promise<Response> {
  const deps = withOneRate(routeDeps);
  const opened = await openCredit(deps, c);
  if (opened instanceof Response) {
    return opened;
  }
  const payGate = requireAction(opened.account, 'forum.pay');
  if (!payGate.ok) {
    return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: payGate.missing }, 409);
  }
  await confirmReplacedBills(deps, opened.row, (plan) =>
    plan.due.filter((share) => share.canReceive),
  );
  return deps.store.withMessageLock(opened.row.id, async (locked) => {
    const row = await lockedCredit(locked, opened);
    if (row === undefined) {
      return c.json({ error: 'Not found' }, 404);
    }
    opened.row = row;
    opened.nowMs = deps.now();
    return repaymentDueBillsLocked({ ...deps, store: locked }, c, opened);
  });
}

/** Plan and reserve all due bills while the common message lock is held. */
async function repaymentDueBillsLocked(
  deps: RepaymentDeps,
  c: Context,
  opened: { account: Account; row: MessageRow; nowMs: number },
): Promise<Response> {
  const plan = await duePlan(deps, opened.row, opened.nowMs);
  if (plan === 'unavailable') {
    return c.json({ error: 'Ask amount is unavailable' }, 503);
  }
  if (plan.due.length === 0) {
    return c.json({ bills: [], waiting: [] }, 200);
  }
  const fiat = isFiatCredit(opened.row);
  // One limiter hit per call, taken by the first bill that has to be minted.
  let minted: boolean | undefined;
  const mayMint = (): boolean => {
    minted ??= repaymentLimiterOf(deps).allow(opened.account.id, opened.nowMs);
    return minted;
  };
  const givers = new Map<string, ReturnType<typeof publicGiver>>();
  const giverOf = (accountId: string): ReturnType<typeof publicGiver> => {
    let giver = givers.get(accountId);
    if (giver === undefined) {
      giver = publicGiver(deps, accountId);
      givers.set(accountId, giver);
    }
    return giver;
  };
  // Givers whose wallet refused a zap in this call; their later shares wait.
  const refused = new Set<string>();
  const bills: Record<string, unknown>[] = [];
  const waiting: Record<string, unknown>[] = [];
  let replacedBillOpen = false;
  for (const share of plan.due) {
    const payable = share.canReceive && !refused.has(share.accountId);
    // A payable share past the cap comes on the next call; skip it before any work.
    if (payable && bills.length >= REPAYMENT_BILLS_MAX) {
      continue;
    }
    const shareParts = unpaidShareParts(share);
    const price = await invoicePartsPricer(deps, opened.row, shareParts);
    if (price === null) {
      return c.json({ error: 'Ask amount is unavailable' }, 503);
    }
    const waitingSats = pricedSum(price, shareParts) as number;
    const waitingUnits = share.units - share.paidUnits;
    const giver = await giverOf(share.accountId);
    const waitingLine = {
      dayIndex: share.dayIndex,
      recipientAccountId: share.accountId,
      name: giver.name,
      username: giver.username,
      amountSats: waitingSats,
      amount: fiat ? formatCents(waitingUnits) : null,
    };
    if (!payable) {
      waiting.push(waitingLine);
      continue;
    }
    const part = billableSharePart(share);
    const sats = pricedSum(price, [part]) as number;
    const line = {
      dayIndex: share.dayIndex,
      recipientAccountId: share.accountId,
      name: giver.name,
      username: giver.username,
      amountSats: sats,
      amount: fiat ? formatCents(part.units) : null,
    };
    const bill = await repaymentBillLocked(
      deps,
      opened,
      {
        dayIndex: share.dayIndex,
        accountId: share.accountId,
        shareUnits: share.units,
        sats,
        description: part.description,
      },
      mayMint,
    );
    if (!bill.ok) {
      if (bill.replacedBillOpen === true) {
        replacedBillOpen = true;
        continue;
      }
      if (bill.body.code === CANNOT_RECEIVE) {
        refused.add(share.accountId);
        waiting.push(waitingLine);
        continue;
      }
      return billError(c, bill);
    }
    bills.push({
      ...line,
      amountSats: bill.amountSats,
      pr: bill.pr,
      sparkInvoice: bill.sparkInvoice,
    });
  }
  if (replacedBillOpen && bills.length === 0) {
    return c.json({ error: OPEN_PAYMENT_BODY }, 409);
  }
  return c.json({ bills, waiting }, 200);
}

/** Parsed free amount from `POST /messages/:id/repayment` in loan units. */
type PrepayAmount = { units: bigint; typed: string };

const AMOUNT_TOO_HIGH_BODY = 'Amount is above what is left';
const INVALID_AMOUNT_BODY = 'Invalid amount';
const NOTHING_DUE_BODY = 'Nothing is due';
const OPEN_PAYMENT_BODY = 'A payment for this share is still open';
const TOO_MANY_SHARES_BODY = 'Too many shares for one payment';

/**
 * Whole sats from a BTC prepay amount string. Only digits are accepted.
 *
 * @param amount - Request body amount.
 * @returns Units and the typed string, or null.
 */
function btcPrepayAmount(amount: unknown): PrepayAmount | null {
  if (typeof amount !== 'string' || !/^[0-9]+$/.test(amount)) {
    return null;
  }
  const units = BigInt(amount);
  return units > 0n ? { units, typed: amount } : null;
}

/**
 * Cents from a fiat prepay amount string with at most two decimals.
 * Comma and dot are both accepted; the typed text is kept for the echo.
 *
 * @param amount - Request body amount.
 * @returns Units and the exact typed decimal string, or null.
 */
function fiatPrepayAmount(amount: unknown): { units: bigint; typed: string } | null {
  if (typeof amount !== 'string') {
    return null;
  }
  const typed = amount;
  if (!/^[0-9]+(?:[.,][0-9]{1,2})?$/.test(typed)) {
    return null;
  }
  const normalized = typed.replace(',', '.');
  const units = fiatAmountToCents(normalized) as bigint;
  if (units <= 0n) {
    return null;
  }
  return { units, typed };
}

/**
 * One payment's worth of plan-order allocation, with open bills represented
 * as the same stored description that minted them.
 */
interface PrepayPlan {
  allocation: ReturnType<typeof allocateRepayment>;
  /** Largest prefix that cannot hit an existing-payment conflict. */
  maxUnits: bigint;
  maximumParts: RepaymentAllocationPart[];
  maxAmount: string | null;
  /** The accepted prefix ended because the next receivable share conflicts. */
  stoppedAtBlockingShare: boolean;
  fiat: boolean;
  shares: ShareState[];
  guard: ReplacedBillGuard;
}

/**
 * Read the current plan for a prepayment and allocate one amount.
 *
 * @param deps - Store, auth, spot store, and optional LNURL server.
 * @param row - Funded credit.
 * @param nowMs - Clock.
 * @param amountUnits - Requested units.
 * @param maxParts - Maximum new bills.
 * @returns The allocation and max, or an error.
 */
async function prepayPlan(
  deps: RepaymentDeps,
  row: MessageRow,
  nowMs: number,
  amountUnits: bigint,
  maxParts: number,
): Promise<PrepayPlan | 'unavailable'> {
  const plan = await duePlan(deps, row, nowMs);
  if (plan === 'unavailable') {
    return 'unavailable';
  }
  const fiat = isFiatCredit(row);
  const remainingShares = plan.shares.filter((share) => share.paidUnits < share.units);
  const allocation = allocateRepayment(
    amountUnits,
    remainingShares.map((share) => ({
      dayIndex: share.dayIndex,
      accountId: share.accountId,
      units: share.units,
      paidUnits: share.paidUnits,
      nextPartIndex: share.nextPartIndex,
      openParts: share.openParts,
      canReceive: share.canReceive,
    })),
    maxParts,
  );
  const maximum = maximumAcceptedRepayment(remainingShares);
  return {
    allocation,
    maxUnits: maximum.usedUnits,
    maximumParts: maximum.parts,
    maxAmount: fiat ? formatCents(maximum.usedUnits) : null,
    stoppedAtBlockingShare: maximum.stoppedAtBlockingShare,
    fiat,
    shares: plan.shares,
    guard: plan.guard,
  };
}

/**
 * Largest plan-order prefix an amount request can accept without 409.
 *
 * Unreceivable shares are skipped just as allocation skips them. A receivable
 * share with a legacy/oversized/claim-only reservation, or with an old bill for
 * a replaced wallet that is still payable, is the first blocking share, so no
 * later remainder is advertised even when it could otherwise receive. An
 * expired old bill does not block here: only a pay request asks whether it was
 * paid.
 */
function maximumAcceptedRepayment(
  shares: readonly ShareState[],
  maxBills: number = Number.MAX_SAFE_INTEGER,
): ReturnType<typeof allocateRepayment> & { stoppedAtBlockingShare: boolean } {
  const prefix: ShareState[] = [];
  let stoppedAtBlockingShare = false;
  for (const share of shares) {
    if (
      share.canReceive &&
      share.paidUnits < share.units &&
      (share.legacyOpen || share.replacedBillOpen)
    ) {
      stoppedAtBlockingShare = true;
      break;
    }
    prefix.push(share);
  }
  const maxUnits = prefix
    .filter((share) => share.canReceive && share.paidUnits < share.units)
    .reduce((sum, share) => sum + share.units - share.paidUnits, 0n);
  return {
    ...allocateRepayment(
      maxUnits,
      prefix.map((share) => ({
        dayIndex: share.dayIndex,
        accountId: share.accountId,
        units: share.units,
        paidUnits: share.paidUnits,
        nextPartIndex: share.nextPartIndex,
        openParts: share.openParts,
        canReceive: share.canReceive,
      })),
      maxBills,
    ),
    stoppedAtBlockingShare,
  };
}

/**
 * `POST /messages/:id/repayment/close`: end collecting on the caller's live
 * repayable ask. Sets `goal_closed_at`; a still-collecting ask also gets
 * `goal_funded_at` at the close instant. Idempotent.
 *
 * @param deps - Store, auth, and clock.
 * @param c - Request.
 * @returns The stored timestamps and collected total, or an error.
 */
export async function repaymentClose(deps: RepaymentDeps, c: Context): Promise<Response> {
  const opened = await openCredit(deps, c, { allowCollecting: true });
  if (opened instanceof Response) {
    return opened;
  }
  const payGate = requireAction(opened.account, 'forum.pay');
  if (!payGate.ok) {
    return c.json({ error: MISSING_REQUIREMENTS_ERROR, missing: payGate.missing }, 409);
  }
  return deps.store.withMessageLock(opened.row.id, async (locked) => {
    const row = await lockedCredit(locked, opened, true);
    if (row === undefined) {
      return c.json({ error: 'Not found' }, 404);
    }
    const lockedDeps = { ...deps, store: locked };
    const beforeClose = await creditOwed(lockedDeps, row);
    if (beforeClose.owed === 'unavailable' && row.goalFundedAt instanceof Date) {
      return c.json({ error: 'Ask amount is unavailable' }, 503);
    }
    const closed = await locked.closeCredit(row.id, new Date(deps.now()), true);
    if (closed === undefined) {
      return c.json({ error: 'Not found' }, 404);
    }
    const closedRow = await lockedCredit(locked, opened);
    if (closedRow === undefined) {
      return c.json({ error: 'Not found' }, 404);
    }
    // An early fiat close freezes collected gift-time cents (including missing
    // snapshots as zero), so its final debt comes from the same locked state.
    const { owed } =
      row.goalFundedAt === null && isFiatCredit(row)
        ? await creditOwed(lockedDeps, closedRow)
        : beforeClose;
    if (owed === 'unavailable') {
      return c.json({ error: 'Ask amount is unavailable' }, 503);
    }
    // Debt stays bounded at funding. The close receipt is also immutable: an
    // idempotent call sees only receipts recorded through the first close.
    const fiat = isFiatCredit(closedRow);
    const includeUnassignedFiat = fiat && !closedRow.goalDebtFrozen;
    const collectedPayers = await locked.previewCreditPayerSnapshot(
      closedRow.id,
      fiat ? (closedRow.goalCurrency as GoalFiatCode) : 'USD',
      'closed',
      includeUnassignedFiat,
    );
    const collectedUnits = closedRow.goalDebtFrozen
      ? owed.reduce((sum, payer) => sum + payer.units, 0n)
      : collectedPayers.reduce((sum, payer) => sum + payer.units, 0n);
    const collectedSats =
      collectedPayers.reduce((sum, payer) => sum + payer.sats, 0) +
      (includeUnassignedFiat
        ? 0
        : await locked.sumUnassignedCreditSats(closedRow.id, true, 'closed'));
    return c.json(
      {
        fundedAt: closed.fundedAt.toISOString(),
        closedAt: closed.closedAt.toISOString(),
        collectedSats,
        collectedAmount: fiat ? formatCents(collectedUnits) : null,
      },
      200,
    );
  });
}

/**
 * Largest amount up to the request that fits into {@link REPAYMENT_BILLS_MAX}
 * bills, counting open bills first. A share reached after the cap contributes
 * nothing.
 *
 * @param shares - Current plan shares in order.
 * @param requested - Requested units.
 * @returns Units covered by the first 60 parts.
 */
function cappedAllocation(
  shares: readonly ShareState[],
  requested: bigint,
): ReturnType<typeof allocateRepayment> {
  return allocateRepayment(
    requested,
    shares.map((share) => ({
      dayIndex: share.dayIndex,
      accountId: share.accountId,
      units: share.units,
      paidUnits: share.paidUnits,
      nextPartIndex: share.nextPartIndex,
      openParts: share.openParts,
      canReceive: share.canReceive,
    })),
    REPAYMENT_BILLS_MAX,
  );
}

/** Close when needed, then plan and reserve a prepayment under one message lock. */
async function repaymentAmountLocked(
  deps: RepaymentDeps,
  c: Context,
  opened: { account: Account; row: MessageRow; nowMs: number },
  parsed: PrepayAmount,
): Promise<Response> {
  if (opened.row.goalFundedAt === null && opened.row.goalClosedAt === null) {
    const closed = await deps.store.closeCredit(opened.row.id, new Date(deps.now()), true);
    if (closed === undefined) {
      return c.json({ error: 'Not found' }, 404);
    }
    const closedRow = await lockedCredit(deps.store, opened);
    // `closeCredit` succeeded while this message lock is still held, so the
    // same credit cannot disappear before this locked read completes.
    opened.row = closedRow!;
  }
  const plan = await prepayPlan(
    deps,
    opened.row,
    opened.nowMs,
    parsed.units,
    Number.MAX_SAFE_INTEGER,
  );
  if (plan === 'unavailable') {
    return c.json({ error: 'Ask amount is unavailable' }, 503);
  }
  if (plan.allocation.maxUnits === 0n) {
    return c.json({ error: NOTHING_DUE_BODY }, 400);
  }
  if (parsed.units > plan.maxUnits) {
    if (plan.stoppedAtBlockingShare) {
      return c.json({ error: OPEN_PAYMENT_BODY }, 409);
    }
    const price = await invoicePartsPricer(deps, opened.row, plan.maximumParts);
    const maxSats = price === null ? null : pricedSum(price, plan.maximumParts);
    if (maxSats === null) {
      return c.json({ error: 'Ask amount is unavailable' }, 503);
    }
    return c.json(
      {
        error: AMOUNT_TOO_HIGH_BODY,
        code: 'amount_too_high',
        maxSats,
        maxAmount: plan.maxAmount,
      },
      400,
    );
  }
  if (plan.allocation.openBillExceedsAmount) {
    return c.json({ error: OPEN_PAYMENT_BODY }, 409);
  }
  if (plan.allocation.parts.length > REPAYMENT_BILLS_MAX) {
    const capped = cappedAllocation(plan.shares, parsed.units);
    const cappedUnits = capped.parts.reduce((sum, part) => sum + part.units, 0n);
    const price = await invoicePartsPricer(deps, opened.row, capped.parts);
    const cappedSats = price === null ? null : pricedSum(price, capped.parts);
    if (cappedSats === null) {
      return c.json({ error: 'Ask amount is unavailable' }, 503);
    }
    return c.json(
      {
        error: TOO_MANY_SHARES_BODY,
        code: 'too_many_shares',
        maxSats: cappedSats,
        maxAmount: plan.fiat ? formatCents(cappedUnits) : null,
      },
      400,
    );
  }
  for (const part of plan.allocation.parts) {
    if (part.open && part.description !== undefined) {
      const attempt = await deps.store.findOkInvoiceByDescription(opened.row.id, part.description);
      if (
        !plan.fiat &&
        attempt !== undefined &&
        attempt.pr !== null &&
        attempt.amountSats !== Number(part.units)
      ) {
        return c.json({ error: OPEN_PAYMENT_BODY }, 409);
      }
    }
  }
  let mintAllowed: boolean | undefined;
  const mayMint = (): boolean => {
    mintAllowed ??= repaymentLimiterOf(deps).allow(opened.account.id, opened.nowMs);
    return mintAllowed;
  };
  const givers = new Map<string, ReturnType<typeof publicGiver>>();
  const giverOf = (accountId: string): ReturnType<typeof publicGiver> => {
    let giver = givers.get(accountId);
    if (giver === undefined) {
      giver = publicGiver(deps, accountId);
      givers.set(accountId, giver);
    }
    return giver;
  };
  const refused = new Set<string>();
  const shares = new Map(
    plan.shares.map((share) => [`${share.dayIndex}:${share.accountId}`, share]),
  );
  // An old bill for a replaced wallet that is open or may be paid refuses an
  // allocation before any of its bills is minted.
  const reachesHeldShare = (candidate: typeof plan.allocation): boolean =>
    replacedBillsHold(
      plan.guard,
      candidate.parts.flatMap(
        (part) => (shares.get(`${part.dayIndex}:${part.accountId}`) as ShareState).replacedBills,
      ),
      opened.nowMs,
    );
  if (reachesHeldShare(plan.allocation)) {
    return c.json({ error: OPEN_PAYMENT_BODY }, 409);
  }
  const allocationShares = (): Parameters<typeof allocateRepayment>[1] =>
    plan.shares.map((share) => ({
      dayIndex: share.dayIndex,
      accountId: share.accountId,
      units: share.units,
      paidUnits: share.paidUnits,
      nextPartIndex: share.nextPartIndex,
      openParts: share.openParts,
      canReceive: share.canReceive && !refused.has(share.accountId),
    }));
  const partKey = (part: (typeof plan.allocation.parts)[number]): string =>
    `${part.dayIndex}:${part.accountId}:${part.partIndex}:${part.units.toString()}`;
  const completed = new Map<string, Record<string, unknown>>();
  const completedParts = new Map<string, (typeof plan.allocation.parts)[number]>();
  const fixedUnitsForShare = (dayIndex: number, accountId: string): bigint =>
    [...completedParts.values()]
      .filter((part) => part.dayIndex === dayIndex && part.accountId === accountId)
      .reduce((sum, part) => sum + part.units, 0n);
  const waitingParts = (
    waitingShare: (typeof plan.allocation.waiting)[number],
  ): PricedSharePart[] => {
    const share = shares.get(`${waitingShare.dayIndex}:${waitingShare.accountId}`) as ShareState;
    const completedIndexes = new Set(
      [...completedParts.values()]
        .filter(
          (part) =>
            part.dayIndex === waitingShare.dayIndex && part.accountId === waitingShare.accountId,
        )
        .map((part) => part.partIndex),
    );
    return unpaidShareParts({
      ...share,
      paidUnits: share.paidUnits + fixedUnitsForShare(share.dayIndex, share.accountId),
      openParts: share.openParts.filter((part) => !completedIndexes.has(part.partIndex)),
    });
  };
  const partsToPrice = (candidate: typeof plan.allocation): PricedSharePart[] => [
    ...candidate.parts,
    ...candidate.waiting.flatMap(waitingParts),
  ];
  let allocation = plan.allocation;
  let price: Awaited<ReturnType<typeof sharePricer>>;
  allocationLoop: while (true) {
    // Validate exactly what this allocation will invoice or print. A refusal
    // starts another iteration, so fallback parts are priced only when reached.
    const allocationPrice = await invoicePartsPricer(deps, opened.row, partsToPrice(allocation));
    if (allocationPrice === null) {
      return c.json({ error: 'Ask amount is unavailable' }, 503);
    }
    price = allocationPrice;
    for (const part of allocation.parts) {
      const key = partKey(part);
      const share = shares.get(`${part.dayIndex}:${part.accountId}`) as ShareState;
      const sats = pricedSum(price, [part]) as number;
      const giver = await giverOf(part.accountId);
      const line = {
        dayIndex: part.dayIndex,
        recipientAccountId: part.accountId,
        name: giver.name,
        username: giver.username,
        amountSats: sats,
        amount: plan.fiat ? formatCents(part.units) : null,
      };
      const bill = await repaymentBillLocked(
        deps,
        opened,
        {
          dayIndex: part.dayIndex,
          accountId: part.accountId,
          shareUnits: share.units,
          sats,
          description:
            part.description ??
            repaymentPartDescription(
              part.dayIndex,
              part.accountId,
              part.partIndex,
              part.units,
              share.units,
            ),
        },
        mayMint,
      );
      if (!bill.ok) {
        if (bill.body.code === CANNOT_RECEIVE) {
          refused.add(part.accountId);
          const fixedUnits = [...completedParts.values()].reduce(
            (sum, completedPart) => sum + completedPart.units,
            0n,
          );
          const remainingUnits = parsed.units - fixedUnits;
          const remainingBillSlots = Math.max(0, REPAYMENT_BILLS_MAX - completedParts.size);
          const replacement = allocateRepayment(
            remainingUnits,
            allocationShares().map((allocationShare) => {
              const fixed = fixedUnitsForShare(allocationShare.dayIndex, allocationShare.accountId);
              const completedIndexes = new Set(
                [...completedParts.values()]
                  .filter(
                    (completedPart) =>
                      completedPart.dayIndex === allocationShare.dayIndex &&
                      completedPart.accountId === allocationShare.accountId,
                  )
                  .map((completedPart) => completedPart.partIndex),
              );
              return {
                ...allocationShare,
                paidUnits: allocationShare.paidUnits + fixed,
                nextPartIndex: Math.max(
                  allocationShare.nextPartIndex,
                  ...[...completedParts.values()]
                    .filter(
                      (completedPart) =>
                        completedPart.dayIndex === allocationShare.dayIndex &&
                        completedPart.accountId === allocationShare.accountId,
                    )
                    .map((completedPart) => completedPart.partIndex + 1),
                ),
                openParts: allocationShare.openParts.filter(
                  (openPart) => !completedIndexes.has(openPart.partIndex),
                ),
              };
            }),
            remainingBillSlots,
          );
          if (replacement.openBillExceedsAmount) {
            return c.json({ error: OPEN_PAYMENT_BODY }, 409);
          }
          if (
            replacement.parts.length === remainingBillSlots &&
            replacement.usedUnits < remainingUnits
          ) {
            allocation = { ...replacement, parts: [] };
            continue allocationLoop;
          }
          if (reachesHeldShare(replacement)) {
            return c.json({ error: OPEN_PAYMENT_BODY }, 409);
          }
          allocation = replacement;
          continue allocationLoop;
        }
        return billError(c, bill);
      }
      completed.set(key, {
        ...line,
        amountSats: bill.amountSats,
        pr: bill.pr,
        sparkInvoice: bill.sparkInvoice,
      });
      completedParts.set(key, part);
    }
    break;
  }
  const finalPartMap = new Map(allocation.parts.map((part) => [partKey(part), part] as const));
  for (const [key, part] of completedParts) {
    finalPartMap.set(key, part);
  }
  const finalParts = [...finalPartMap.values()].sort((a, b) => {
    const aOrder = plan.shares.findIndex(
      (share) => share.dayIndex === a.dayIndex && share.accountId === a.accountId,
    );
    const bOrder = plan.shares.findIndex(
      (share) => share.dayIndex === b.dayIndex && share.accountId === b.accountId,
    );
    return aOrder - bOrder || a.partIndex - b.partIndex;
  });
  const bills = finalParts.map((part) => completed.get(partKey(part)) as Record<string, unknown>);
  const waiting: Record<string, unknown>[] = [];
  for (const waitingShare of allocation.waiting) {
    const sats = pricedSum(price, waitingParts(waitingShare)) as number;
    const giver = await giverOf(waitingShare.accountId);
    waiting.push({
      dayIndex: waitingShare.dayIndex,
      recipientAccountId: waitingShare.accountId,
      name: giver.name,
      username: giver.username,
      amountSats: sats,
      amount: plan.fiat ? formatCents(waitingShare.units) : null,
    });
  }
  const amountSats = bills.reduce((sum, bill) => sum + Number(bill['amountSats']), 0);
  return c.json(
    {
      amountSats,
      amount: plan.fiat ? parsed.typed : null,
      bills,
      waiting,
    },
    200,
  );
}

async function openCredit(
  deps: RepaymentDeps,
  c: Context,
  options?: { allowCollecting?: boolean },
): Promise<Response | { account: Account; row: MessageRow; nowMs: number }> {
  const token = bearerToken(c.req.header('authorization'));
  if (token === null) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const account = await resolveSession(deps.authStore, deps.now(), token);
  if (account === null) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const id = c.req.param('id') as string;
  if (!MESSAGE_ID_RE.test(id)) {
    return c.json({ error: 'Not found' }, 404);
  }
  const row = await deps.store.getById(id);
  if (
    row === undefined ||
    row.deletedAt !== null ||
    row.goalRepayable !== true ||
    row.goalTermDays === null ||
    /* v8 ignore next -- copyRow stores null, never undefined */
    row.goalTermDays === undefined ||
    (options?.allowCollecting !== true &&
      (row.goalFundedAt === null ||
        /* v8 ignore next -- copyRow stores null, never undefined */
        row.goalFundedAt === undefined)) ||
    row.accountId !== account.id
  ) {
    return c.json({ error: 'Not found' }, 404);
  }
  return { account, row, nowMs: deps.now() };
}

/**
 * The oldest due, unpaid share whose giver can receive. Shares of a giver who
 * cannot receive are skipped; `waiting` says some were. A due share that
 * has unreserved units that cannot be priced (a fiat loan with no spot, or a
 * spot read that fails) is 503, whoever its giver is. Open bills use their
 * stored sats without a spot.
 *
 * @param deps - Store, auth, and optional spot store.
 * @param row - Funded credit note.
 * @param nowMs - Clock.
 * @returns The next payable share or the route error state.
 */
async function nextShare(
  deps: RepaymentDeps,
  row: MessageRow,
  nowMs: number,
): Promise<{
  daysDue: number;
  daysPaid: number;
  share: {
    dayIndex: number;
    accountId: string;
    sats: number;
    description: string;
    units: bigint;
    shareUnits: bigint;
    partIndex: number;
  } | null;
  waiting: boolean;
  error: string | null;
  status: 400 | 503;
}> {
  const plan = await duePlan(deps, row, nowMs);
  if (plan === 'unavailable') {
    return {
      daysDue: dueDayCount((row.goalFundedAt as Date).getTime(), nowMs, row.goalTermDays as number),
      daysPaid: 0,
      share: null,
      waiting: false,
      error: 'Ask amount is unavailable',
      status: 503,
    };
  }
  const { daysDue, daysPaid } = plan;
  if (plan.due.length === 0) {
    return { daysDue, daysPaid, share: null, waiting: false, error: null, status: 400 };
  }
  const dueParts = unpaidSharesParts(plan.due);
  // Every unreserved due unit needs a price, whether or not its giver can
  // receive. Fully reserved shares need no spot.
  const price = await invoicePartsPricer(deps, row, dueParts);
  if (price === null) {
    return {
      daysDue,
      daysPaid,
      share: null,
      waiting: false,
      error: 'Ask amount is unavailable',
      status: 503,
    };
  }
  const payable = plan.due.find((share) => share.canReceive && share.paidUnits < share.units);
  if (payable === undefined) {
    return { daysDue, daysPaid, share: null, waiting: true, error: null, status: 400 };
  }
  const openPart = payable.openParts[0];
  const units = openPart === undefined ? payable.units - payable.paidUnits : openPart.units;
  const sats = (openPart?.amountSats ?? price(units)) as number;
  return {
    daysDue,
    daysPaid,
    share: {
      dayIndex: payable.dayIndex,
      accountId: payable.accountId,
      sats,
      description:
        openPart?.description ??
        (openPart === undefined && units === payable.units
          ? repaymentDescription(payable.dayIndex, payable.accountId)
          : repaymentPartDescription(
              payable.dayIndex,
              payable.accountId,
              payable.nextPartIndex,
              units,
              payable.units,
            )),
      units,
      shareUnits: payable.units,
      partIndex: openPart?.partIndex ?? payable.nextPartIndex,
    },
    waiting: false,
    error: null,
    status: 400,
  };
}

/** What `GET /me/loans` needs. */
export type MyLoansRouteDeps = Pick<
  RepaymentDeps,
  'store' | 'authStore' | 'now' | 'fxSpot' | 'lnurlServer' | 'storedSparkInvoices'
>;

/**
 * Sum new parts at the current price and open parts at their stored invoice sats.
 *
 * @param price - Units → sats.
 * @param shares - Shares or allocation parts to price.
 * @returns Sats, or null.
 */
function pricedSum(
  price: (units: bigint) => number | null,
  shares: readonly { units: bigint; open?: boolean; amountSats?: number }[],
): number | null {
  let total = 0;
  for (const share of shares) {
    const sats = share.open === true ? (share.amountSats as number) : price(share.units);
    if (sats === null) {
      return null;
    }
    total += sats;
  }
  return total;
}

type PricedSharePart = { units: bigint; open?: boolean; amountSats?: number };

/** Open bills at stored sats, followed by the unreserved remainder of one share. */
function unpaidShareParts(
  share: Pick<ShareState, 'units' | 'paidUnits' | 'openParts'>,
): PricedSharePart[] {
  const reservedUnits = share.openParts.reduce((sum, part) => sum + part.units, 0n);
  const unreservedUnits = share.units - share.paidUnits - reservedUnits;
  return unreservedUnits > 0n
    ? [...share.openParts, { units: unreservedUnits }]
    : [...share.openParts];
}

/** Flatten the stored and unreserved parts of several unpaid shares. */
function unpaidSharesParts(
  shares: readonly Pick<ShareState, 'units' | 'paidUnits' | 'openParts'>[],
): PricedSharePart[] {
  return shares.flatMap(unpaidShareParts);
}

/** Read a pricer only when at least one part has not already been invoiced. */
async function sharePartsPricer(
  deps: RepaymentDeps,
  row: MessageRow,
  parts: readonly PricedSharePart[],
): Promise<Awaited<ReturnType<typeof sharePricer>>> {
  return parts.some((part) => part.open !== true)
    ? sharePricer(deps, row).catch(() => () => null)
    : () => null;
}

/** Require every unreserved part to have a positive invoice price. */
async function invoicePartsPricer(
  deps: RepaymentDeps,
  row: MessageRow,
  parts: readonly PricedSharePart[],
): Promise<Awaited<ReturnType<typeof sharePricer>> | null> {
  const price = await sharePartsPricer(deps, row, parts);
  return parts.some((part) => part.open !== true && (price(part.units) ?? 0) <= 0) ? null : price;
}

/**
 * One row of `GET /me/loans`, or null when the loan is fully repaid.
 *
 * @param deps - Store, auth, spot store, and the optional LNURL server.
 * @param row - Live repayable ask of the caller.
 * @param nowMs - Clock.
 * @param reads - Giver accounts the request has read already.
 * @returns The row, null, or `unavailable` when the debt cannot be computed.
 */
async function loanRow(
  deps: MyLoansRouteDeps,
  row: MessageRow,
  nowMs: number,
  reads: GiverReads,
): Promise<Record<string, unknown> | null | 'unavailable'> {
  const fiat = isFiatCredit(row);
  const cents = (units: bigint): string | null => (fiat ? formatCents(units) : null);
  const fundedAt = row.goalFundedAt instanceof Date ? row.goalFundedAt : null;
  const base = {
    messageId: row.id,
    text: Array.from(row.text).slice(0, LOAN_TEXT_CHARS).join(''),
    createdAt: row.createdAt.toISOString(),
    // A repayable ask always stores goal_sats (message_goal_repayable_chk).
    goalSats: row.goalSats as number,
    sats: row.sats,
    goalCurrency: row.goalCurrency ?? 'BTC',
    goalAmount: row.goalAmount ?? String(row.goalSats),
    goalAmountUsd: row.goalAmountUsd ?? null,
    goalAmountChf: row.goalAmountChf ?? null,
    goalAmountEur: row.goalAmountEur ?? null,
    goalAmountPhp: row.goalAmountPhp ?? null,
    amountUsd: row.amountUsd ?? null,
    amountChf: row.amountChf ?? null,
    amountEur: row.amountEur ?? null,
    amountPhp: row.amountPhp ?? null,
    termDays: row.goalTermDays,
    fundedAt: fundedAt === null ? null : fundedAt.toISOString(),
    closedAt: row.goalClosedAt instanceof Date ? row.goalClosedAt.toISOString() : null,
  };
  if (fundedAt === null) {
    let named: { accountId: string; units: bigint }[];
    if (fiat) {
      named = (
        await deps.store.previewCreditPayerSnapshot(
          row.id,
          row.goalCurrency as GoalFiatCode,
          new Date(nowMs),
        )
      ).map((payer) => ({ accountId: payer.accountId, units: payer.units }));
    } else {
      const { owed } = await creditOwed(deps, row);
      // Sats with no account are not repaid, as in the schedule.
      named = (owed as { accountId: string; units: bigint }[]).filter(
        (payer) => payer.accountId !== '',
      );
    }
    named = named.filter((payer) => payer.units > 0n);
    const receivers = await receiverMap(
      deps,
      named.map((payer) => payer.accountId),
      reads,
    );
    const payable = named.filter((payer) => receivers.get(payer.accountId) !== null);
    // The rate is read only when there is a debt to price. An unavailable
    // rate leaves the affected sat fields null on this read path.
    const price =
      named.length === 0 ? undefined : await sharePricer(deps, row).catch(() => () => null);
    const maxUnits = payable.reduce((sum, payer) => sum + payer.units, 0n);
    const payableIds = new Set(payable.map((payer) => payer.accountId));
    const totalShares = repaymentSchedule(row.goalTermDays as number, named);
    const maximumShares = totalShares.filter((share) => payableIds.has(share.accountId));
    const maximum = allocateRepayment(
      maxUnits,
      maximumShares.map((share) => ({
        ...share,
        paidUnits: 0n,
        nextPartIndex: 0,
        openParts: [],
        canReceive: true,
      })),
      REPAYMENT_BILLS_MAX,
    );
    return {
      ...base,
      daysDue: 0,
      daysPaid: 0,
      repaidSats: 0,
      totalSats: price === undefined ? 0 : pricedSum(price, totalShares),
      maxSats: price === undefined ? (fiat ? null : 0) : pricedSum(price, maximum.parts),
      maxAmount: cents(maximum.usedUnits),
      due: {
        payableSats: 0,
        payableAmount: cents(0n),
        payablePeople: 0,
        waitingSats: 0,
        waitingAmount: cents(0n),
        waitingPeople: 0,
        waitingShares: 0,
        behindDays: 0,
        lastPayment: false,
      },
      next: null,
    };
  }
  const plan = await duePlan(deps, row, nowMs, undefined, reads);
  if (plan === 'unavailable') {
    return 'unavailable';
  }
  const open = plan.shares.filter((share) => share.paidUnits < share.units);
  if (open.length === 0) {
    return null;
  }
  // Read the spot only when an unpaid unit is not covered by an open bill.
  // An unavailable spot leaves the affected new-unit sat sums null.
  const openParts = unpaidSharesParts(open);
  const price = await sharePartsPricer(deps, row, openParts);
  const paidParts = plan.parts;
  const partKeys = new Set(paidParts.map((part) => `${part.dayIndex}:${part.recipientAccountId}`));
  const legacyRepaidSats = plan.paid
    .filter((item) => !partKeys.has(`${item.dayIndex}:${item.recipientAccountId}`))
    .reduce((sum, item) => sum + item.dueSats, 0);
  const repaidSats = paidParts.reduce((sum, part) => sum + part.sats, legacyRepaidSats);
  const openSats = pricedSum(price, openParts);
  const payable = plan.due.filter((share) => share.canReceive);
  const waiting = plan.due.filter((share) => !share.canReceive);
  const remainderUnits = (shares: readonly ShareState[]): bigint =>
    shares.reduce((sum, share) => sum + share.units - share.paidUnits, 0n);
  const people = (shares: readonly { accountId: string }[]): number =>
    new Set(shares.map((share) => share.accountId)).size;
  const today = Math.floor((nowMs - repaymentStartMs(fundedAt.getTime())) / 86_400_000);
  const behind = new Set(
    plan.due
      .filter((share) => !share.excused && share.dayIndex < today)
      .map((share) => share.dayIndex),
  );
  const nextDay = open.find((share) => share.dayIndex >= plan.daysDue)?.dayIndex;
  const nextShares = open.filter((share) => share.dayIndex === nextDay);
  const maximum = maximumAcceptedRepayment(plan.shares, REPAYMENT_BILLS_MAX);
  return {
    ...base,
    daysDue: plan.daysDue,
    daysPaid: plan.daysPaid,
    repaidSats,
    totalSats: openSats === null ? null : repaidSats + openSats,
    maxSats: pricedSum(price, maximum.parts),
    maxAmount: cents(maximum.usedUnits),
    due: {
      payableSats: pricedSum(price, unpaidSharesParts(payable)),
      payableAmount: cents(remainderUnits(payable)),
      payablePeople: people(payable),
      waitingSats: pricedSum(price, unpaidSharesParts(waiting)),
      waitingAmount: cents(remainderUnits(waiting)),
      waitingPeople: people(waiting),
      waitingShares: waiting.length,
      behindDays: behind.size,
      lastPayment: payable.length > 0 && payable.length === open.length,
    },
    next:
      nextDay === undefined
        ? null
        : {
            dueOn: repaymentDueDate(fundedAt.getTime(), nextDay),
            sats: pricedSum(price, unpaidSharesParts(nextShares)),
            amount: cents(remainderUnits(nextShares)),
          },
  };
}

/**
 * Due, unpaid shares owed to a caller who cannot receive, over every live
 * funded loan the caller gave to: found through the caller's in-app invoices,
 * kept only when the caller is one of its payers.
 *
 * @param deps - Store, auth, spot store, and the optional LNURL server.
 * @param account - The caller.
 * @param nowMs - Clock.
 * @param reads - Giver accounts the request has read already.
 * @returns Share and loan counts and their sats (null when a fiat share has no
 *   rate), or `unavailable` when a loan's debt cannot be computed.
 */
async function lenderWaiting(
  deps: MyLoansRouteDeps,
  account: Account,
  nowMs: number,
  reads: GiverReads,
): Promise<{ shares: number; loans: number; sats: number | null } | 'unavailable'> {
  if (receivingAddress(account, deps.lnurlServer) !== null) {
    return { shares: 0, loans: 0, sats: 0 };
  }
  const invoices = await deps.store.listInvoiceAttemptsForPayer(account.id);
  const messageIds = new Set(
    invoices
      .filter((invoice) => parseRepaymentDescription(invoice.description) === null)
      .map((invoice) => invoice.messageId),
  );
  let shares = 0;
  const loanSats: (number | null)[] = [];
  for (const id of messageIds) {
    const row = await deps.store.getById(id);
    if (
      row === undefined ||
      row.deletedAt !== null ||
      row.goalRepayable !== true ||
      typeof row.goalTermDays !== 'number' ||
      !(row.goalFundedAt instanceof Date)
    ) {
      continue;
    }
    const payers = await deps.store.listCreditPayers(id);
    if (!payers.some((payer) => payer.accountId === account.id)) {
      continue;
    }
    const plan = await duePlan(deps, row, nowMs, undefined, reads);
    if (plan === 'unavailable') {
      return 'unavailable';
    }
    const mine = plan.due.filter((share) => share.accountId === account.id);
    if (mine.length === 0) {
      continue;
    }
    const mineParts = unpaidSharesParts(mine);
    const price = await sharePartsPricer(deps, row, mineParts);
    shares += mine.length;
    loanSats.push(pricedSum(price, mineParts));
  }
  const availableSats = loanSats.filter((sats): sats is number => sats !== null);
  return {
    shares,
    loans: loanSats.length,
    sats:
      availableSats.length === loanSats.length
        ? availableSats.reduce((sum, sats) => sum + sats, 0)
        : null,
  };
}

/**
 * One public row of `GET /loans/open` before `sortKey` is dropped.
 * `sortKey` orders the row and is not part of the response.
 */
interface OpenLoanRow {
  messageId: string;
  accountId: string;
  name: string;
  currency: string;
  outstanding: string | number;
  overdue: boolean;
  sortKey: string;
}

/**
 * Order key: overdue loans, then currency code, then the remainder descending,
 * then the credit id. The remainder is fixed-width inverted hex so a larger
 * amount sorts first. BTC and the fiat codes are three characters.
 *
 * @param overdue - Whether an earlier day is unpaid.
 * @param currency - Loan currency code.
 * @param remaining - Unpaid plan units.
 * @param messageId - Credit note id.
 * @returns The sort key.
 */
function openLoanSortKey(
  overdue: boolean,
  currency: string,
  remaining: bigint,
  messageId: string,
): string {
  const hex = remaining.toString(16).padStart(20, '0');
  let inverted = '';
  for (const digit of hex) {
    inverted += (15 - Number.parseInt(digit, 16)).toString(16);
  }
  return `${overdue ? '0' : '1'}${currency}${inverted}${messageId}`;
}

/**
 * `GET /me/loans` for the signed-in member, and public `GET /loans/open`.
 *
 * @param deps - Store, auth, clock, spot store, and the optional LNURL server.
 * @returns A Hono app with both routes.
 */
export function myLoansRoutes(deps: MyLoansRouteDeps): Hono {
  const app = new Hono();
  app.get('/me/loans', async (c) => {
    const token = bearerToken(c.req.header('authorization'));
    const account = token === null ? null : await resolveSession(deps.authStore, deps.now(), token);
    if (account === null) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const nowMs = deps.now();
    const oneRate = withOneRate(deps);
    // One read per giver, however many loans of the response name them.
    const reads = newGiverReads();
    try {
      const authored = await deps.store.listAuthoredMessages(account.id);
      const loans: Record<string, unknown>[] = [];
      for (const row of authored) {
        if (
          row.parentId !== null ||
          row.deletedAt !== null ||
          row.goalRepayable !== true ||
          typeof row.goalTermDays !== 'number'
        ) {
          continue;
        }
        const loan = await loanRow(oneRate, row, nowMs, reads);
        if (loan === 'unavailable') {
          return c.json({ error: 'Ask amount is unavailable' }, 503);
        }
        if (loan !== null) {
          loans.push(loan);
        }
      }
      const waiting = await lenderWaiting(oneRate, account, nowMs, reads);
      if (waiting === 'unavailable') {
        return c.json({ error: 'Ask amount is unavailable' }, 503);
      }
      return c.json(
        {
          sundayRest: isSundayRestHeader(nowMs, c.req.header('Time-Zone')),
          loans,
          lenderWaiting: waiting,
        },
        200,
      );
    } catch {
      logEvent('me.loans.failed');
      return c.json({ error: 'Messages are unavailable' }, 503);
    }
  });
  app.get('/loans/open', async (c) => {
    const nowMs = deps.now();
    const today = utcDayKey(nowMs);
    try {
      const credits = await deps.store.listFundedCredits();
      const rows: OpenLoanRow[] = [];
      for (const row of credits) {
        const { owed } = await creditOwed(deps, row);
        if (owed === 'unavailable') {
          return c.json({ error: 'Ask amount is unavailable' }, 503);
        }
        const paid = await deps.store.listRepayments(row.id);
        const parts = await deps.store.listRepaymentParts(row.id);
        const lines = creditLedgerLines(row, nowMs, owed, paid, parts);
        let remaining = 0n;
        let overdue = false;
        for (const line of lines) {
          remaining += line.units - line.paidUnits;
          if ((line.dueOn as string) < today && line.paidUnits < line.units) {
            overdue = true;
          }
        }
        if (remaining === 0n) {
          continue;
        }
        const fiat = isFiatCredit(row);
        let currency = 'BTC';
        if (fiat) {
          currency = row.goalCurrency as 'USD' | 'CHF' | 'EUR' | 'PHP';
        }
        const giver = await publicGiver(deps, row.accountId as string);
        rows.push({
          messageId: row.id,
          accountId: row.accountId as string,
          name: giver.name,
          currency,
          outstanding: fiat ? formatCents(remaining) : Number(remaining),
          overdue,
          sortKey: openLoanSortKey(overdue, currency, remaining, row.id),
        });
      }
      rows.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
      return c.json(
        rows.map((row) => ({
          messageId: row.messageId,
          accountId: row.accountId,
          name: row.name,
          currency: row.currency,
          outstanding: row.outstanding,
          overdue: row.overdue,
        })),
        200,
      );
    } catch {
      logEvent('loans.open.failed');
      return c.json({ error: 'Messages are unavailable' }, 503);
    }
  });
  return app;
}

const FIAT_CURRENCIES = new Set(['USD', 'CHF', 'EUR', 'PHP']);

function isFiatCredit(row: MessageRow): boolean {
  return FIAT_CURRENCIES.has(row.goalCurrency ?? '');
}
