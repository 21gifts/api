import { Hono } from 'hono';
import type { OperatorLogin } from '@/lib/operator-login';
import { z } from 'zod';
import type { AuthStore } from '@/lib/auth/store';
import { parseClientInstant } from '@/lib/client-instant';
import type { LnurlServerConfig } from '@/lib/config';
import type { ConversationStore } from '@/lib/conversation-store';
import { replayPayoutWindow } from '@/lib/cutover-replay';
import { requireOperator } from '@/lib/operator';
import { logEvent } from '@/lib/log';
import type { MessageInvoiceAttempt, MessageStore, ZapIngestRow } from '@/lib/message-store';
import type { NotificationStore } from '@/lib/notification-store';
import { settleInvoiceManually } from '@/lib/nostr/zap-index';
import type { PushStore } from '@/lib/push-store';
import { receivingAddress } from '@/lib/receiving-address';
import { effectiveStatus, utcDayKey } from '@/lib/funding';
import { InMemoryFundingStore, type FundingStore } from '@/lib/funding-store';
import type { DailyRosterStore } from '@/lib/daily-roster-store';
import type { FxSpotStore } from '@/lib/fx-spot-store';
import { loadPayoutEligibility } from '@/lib/payout-eligibility';
import type { WalletTransferStore } from '@/lib/wallet-transfer-store';
import type { GiftStore } from '@/lib/gift-store';
import type { SpendPing } from '@/lib/spend-ping';
import type { TrustStore } from '@/lib/trust-store';
import { welcomeSweepCandidates, type WelcomeSweepSwitch } from '@/lib/welcome-media';
import { MESSAGE_ID_RE, SHOWN_CREDIT_CURRENCY_ERROR } from '@/routes/messages';

/**
 * Operator debug surface for `message_invoice` attempts (forum and
 * conversation invoices, including `conversationId` and
 * `conversationMessageId`) and zap ingest rows.
 * Authenticated by an operator key token of the SSH key login (Bearer), not by an end-user session.
 */

/** Collaborators the debug payment routes need. */
export interface DebugPaymentsRouteDeps {
  /** Server-verified wallet transfers for replay and manual payout eligibility. */
  walletTransfers?: Pick<WalletTransferStore, 'hasShopPayment'>;
  /** Forum persistence port. */
  store: MessageStore;
  /** Shared account persistence for payer attribution and notifications. */
  auth: AuthStore;
  /** Clock returning epoch milliseconds. */
  now: () => number;
  /** Optional Web Push persistence used by zap notification fan-out. */
  pushStore?: PushStore;
  /** Optional in-app notification persistence. */
  notificationStore?: NotificationStore;
  /** Optional spend ping after a platform-note compose creates a top-level post. */
  spendPing?: SpendPing;
  /** Optional funding grants; compose spend pings use the same `eligibleToday` gate as `POST /messages`. */
  fundingStore?: FundingStore;
  /** First UTC day the 21.gifts recovery share is required for a payout (`RECOVERY_SHARE_REQUIRED_FROM`). Omitted or `null` → not required yet. */
  recoveryShareRequiredFrom?: string | null;
  /** Daily payout roster for the daily grant's 50 % shop-spend minimum. */
  rosterStore?: Pick<DailyRosterStore, 'get'>;
  /** Stored BTC-USD spot for the daily grant's 50 % shop-spend minimum. */
  fxSpotStore?: Pick<FxSpotStore, 'latest'>;
  /** LNURL server config for the spend ping's receiving address; omitted → none. */
  lnurlServer?: LnurlServerConfig;
  /** Moderator group messages for the window replay. */
  conversationStore: ConversationStore;
  /** Verifications (welcome triggers) for the window replay. */
  trustStore: TrustStore;
  /**
   * Gift ledger for the window replay's already-paid check and the welcome
   * check of the welcome sweep dry-run.
   */
  giftStore: Pick<GiftStore, 'listOutbound' | 'listLegacyWelcomeAccountIds'>;
  /** SSH key login whose short-lived tokens this route accepts. */
  operatorLogin?: OperatorLogin | undefined;
  /** Switch of the 15-minute welcome sweep that `GET` and `PUT /welcome-sweep` read and set. */
  welcomeSweep: WelcomeSweepSwitch;
}

const DEBUG_LIST_LIMIT = 200;

/**
 * 409 of `POST /debug/invoices/settle` when a gift to a fiat credit that is
 * still collecting has no amount in the credit currency that the server
 * checked: an invoice pinned with amounts the server never checked
 * (`fiat_unchecked`), or an unpinned invoice (`spot_unavailable`), which a
 * manual settle never prices because the payment time is not known.
 * `GET /debug/invoices` shows both marks (`fiatPinned`, `fiatSpotChecked`).
 */
const SETTLE_UNCHECKED_AMOUNT_ERROR = 'A gift to this credit needs a checked amount';

/** Longest window `POST /spend-ping` replays in one call. */
const REPLAY_WINDOW_MAX_MS = 48 * 60 * 60 * 1000;

/**
 * Parse the window body `{ from, to, dryRun? }` of `POST /spend-ping`.
 *
 * @param body - Request body object.
 * @param nowMs - Clock.
 * @returns Window in epoch ms, or `null` when an instant is refused by
 *   `parseClientInstant`, the window is empty or longer than 48 hours, or
 *   `dryRun` is not a boolean.
 */
function parseReplayWindow(
  body: object,
  nowMs: number,
): { fromMs: number; toMs: number; dryRun: boolean } | null {
  const { from, to, dryRun } = body as { from?: unknown; to?: unknown; dryRun?: unknown };
  if (dryRun !== undefined && typeof dryRun !== 'boolean') {
    return null;
  }
  const fromMs = parseClientInstant(from, nowMs)?.getTime();
  const toMs = parseClientInstant(to, nowMs)?.getTime();
  if (fromMs === undefined || toMs === undefined) {
    return null;
  }
  if (fromMs >= toMs || toMs - fromMs > REPLAY_WINDOW_MAX_MS) {
    return null;
  }
  return { fromMs, toMs, dryRun: dryRun === true };
}
const welcomeSweepBody = z.object({ enabled: z.boolean() }).strict();

/** Public JSON for one invoice attempt (ISO dates; no secrets). */
function serializeInvoice(row: MessageInvoiceAttempt): Record<string, unknown> {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    messageId: row.messageId,
    payerAccountId: row.payerAccountId,
    authorAccountId: row.authorAccountId,
    amountSats: row.amountSats,
    lightningAddress: row.lightningAddress,
    zapRequest: row.zapRequest,
    result: row.result,
    httpStatus: row.httpStatus,
    pr: row.pr,
    paymentHash: row.paymentHash,
    description: row.description,
    descriptionHash: row.descriptionHash,
    isNip57Invoice: row.isNip57Invoice,
    lnurlResponse: row.lnurlResponse,
    conversationId: row.conversationId ?? null,
    conversationMessageId: row.conversationMessageId ?? null,
    fiatPinned: row.fiatPinned === true,
    fiatSpotChecked: row.fiatSpotChecked === true,
    amountUsd: row.amountUsd ?? null,
    amountChf: row.amountChf ?? null,
    amountEur: row.amountEur ?? null,
    amountPhp: row.amountPhp ?? null,
  };
}

/** Public JSON for one zap ingest row (ISO dates; no secrets). */
function serializeIngest(row: ZapIngestRow): Record<string, unknown> {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    receiptId: row.receiptId,
    noteEventId: row.noteEventId,
    messageId: row.messageId,
    outcome: row.outcome,
    reason: row.reason,
    amountSats: row.amountSats,
    receiptPubkey: row.receiptPubkey,
    receipt: row.receipt,
  };
}

/**
 * Build the `/debug` payment debug routes.
 *
 * @param deps - Stores, clock, optional key login, and optional `spendPing` /
 *   `fundingStore` forwarded into `settleInvoiceManually` for platform-note
 *   compose (same `eligibleToday` gate as `POST /messages`) and used by
 *   `POST /spend-ping`; `conversationStore`, `trustStore`, and `giftStore`
 *   for the window replay. Does not take `postLimiter` or `replyLimiter`; the operator settle
 *   is not the shared top-level or reply note limiter.
 * @returns A Hono app exposing invoice list/manual settle (including whether a
 *   successful settle resumed), zap-ingest list, and `POST /spend-ping`: with
 *   `{ messageId }`, replay one qualifying top-level post onto that post's UTC
 *   day (202 `{ messageId, status: 'accepted' }` or 200
 *   `{ messageId, status: 'skipped', reason }`); with `{ from, to, dryRun? }`,
 *   replay every payout trigger of that window through `replayPayoutWindow`
 *   (200 `{ from, to, dryRun, events, totals }`); and `GET /welcome-sweep` /
 *   `PUT /welcome-sweep` (the sweep switch and the accounts the sweep would ping
 *   now, without pinging). Never returns the Lightning address.
 */
export function debugPaymentsRoutes(deps: DebugPaymentsRouteDeps): Hono {
  return new Hono()
    .get('/invoices', requireOperator('read', deps), async (c) => {
      try {
        const invoices = await deps.store.listInvoiceAttempts(DEBUG_LIST_LIMIT);
        logEvent('debug.invoices.listed', { count: invoices.length });
        return c.json({ invoices: invoices.map(serializeInvoice) }, 200);
      } catch {
        logEvent('debug.invoices.list_failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .post('/invoices/settle', requireOperator('admin', deps), async (c) => {
      const body: unknown = await c.req.json().catch(() => null);
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      const paymentHash = (body as { paymentHash?: unknown }).paymentHash;
      const note = (body as { note?: unknown }).note;
      const preimage = (body as { preimage?: unknown }).preimage;
      if (
        typeof paymentHash !== 'string' ||
        typeof note !== 'string' ||
        (preimage !== undefined && typeof preimage !== 'string')
      ) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      try {
        const result = await settleInvoiceManually({
          store: deps.store,
          auth: deps.auth,
          now: deps.now,
          paymentHash,
          note,
          ...(preimage === undefined ? {} : { preimage }),
          ...(deps.pushStore === undefined ? {} : { pushStore: deps.pushStore }),
          ...(deps.notificationStore === undefined
            ? {}
            : { notificationStore: deps.notificationStore }),
          ...(deps.spendPing === undefined ? {} : { spendPing: deps.spendPing }),
          ...(deps.fundingStore === undefined ? {} : { fundingStore: deps.fundingStore }),
          ...(deps.walletTransfers === undefined ? {} : { walletTransfers: deps.walletTransfers }),
          ...(deps.rosterStore === undefined ? {} : { roster: deps.rosterStore }),
          ...(deps.fxSpotStore === undefined ? {} : { fxSpot: deps.fxSpotStore }),
          ...(deps.recoveryShareRequiredFrom === undefined
            ? {}
            : { recoveryShareRequiredFrom: deps.recoveryShareRequiredFrom }),
          ...(deps.lnurlServer === undefined ? {} : { lnurlServer: deps.lnurlServer }),
        });
        if (result.ok) {
          logEvent('debug.invoices.settled', {
            messageId: result.messageId,
            amountSats: result.amountSats,
          });
          return c.json(
            {
              receiptId: result.receiptId,
              messageId: result.messageId,
              amountSats: result.amountSats,
              resumed: result.resumed,
            },
            200,
          );
        }
        switch (result.reason) {
          case 'shape':
            return c.json({ error: 'Invalid payment hash or preimage' }, 400);
          case 'note':
            return c.json({ error: 'Invalid note' }, 400);
          case 'preimage':
            return c.json({ error: 'Preimage does not match payment hash' }, 400);
          case 'invoice':
            return c.json({ error: 'Invoice not found' }, 404);
          case 'conversation':
            return c.json({ error: 'Conversation invoices cannot be settled' }, 409);
          case 'message':
            return c.json({ error: 'Message not found' }, 404);
          case 'duplicate':
            return c.json({ error: 'Already settled' }, 409);
          case 'spot_unavailable':
          case 'fiat_unchecked':
            return c.json({ error: SETTLE_UNCHECKED_AMOUNT_ERROR }, 409);
          case 'credit_currency':
            return c.json({ error: SHOWN_CREDIT_CURRENCY_ERROR }, 409);
        }
      } catch {
        logEvent('debug.invoices.settle_failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .post('/spend-ping', requireOperator('write', deps), async (c) => {
      if (deps.spendPing === undefined) {
        return c.json({ error: 'Spend ping is not configured' }, 503);
      }
      const body: unknown = await c.req.json().catch(() => null);
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      if ('from' in body || 'to' in body) {
        const pingOnDay = deps.spendPing.pingOnDay;
        if (pingOnDay === undefined) {
          return c.json({ error: 'Spend ping is not configured' }, 503);
        }
        const window = 'messageId' in body ? null : parseReplayWindow(body, deps.now());
        if (window === null) {
          return c.json({ error: 'Invalid body' }, 400);
        }
        try {
          const result = await replayPayoutWindow(
            {
              auth: deps.auth,
              messages: deps.store,
              conversations: deps.conversationStore,
              funding: deps.fundingStore ?? new InMemoryFundingStore(),
              ...(deps.walletTransfers === undefined
                ? {}
                : { walletTransfers: deps.walletTransfers }),
              recoveryShareRequiredFrom: deps.recoveryShareRequiredFrom ?? null,
              ...(deps.rosterStore === undefined ? {} : { roster: deps.rosterStore }),
              ...(deps.fxSpotStore === undefined ? {} : { fxSpot: deps.fxSpotStore }),
              trust: deps.trustStore,
              gifts: deps.giftStore,
              spendPing: deps.spendPing,
              pingOnDay: pingOnDay.bind(deps.spendPing),
              ...(deps.lnurlServer === undefined ? {} : { lnurlServer: deps.lnurlServer }),
              now: deps.now,
            },
            window,
          );
          logEvent('debug.spend_ping.replayed', { dryRun: window.dryRun, ...result.totals });
          return c.json(
            {
              from: new Date(window.fromMs).toISOString(),
              to: new Date(window.toMs).toISOString(),
              dryRun: window.dryRun,
              ...result,
            },
            200,
          );
        } catch {
          logEvent('debug.spend_ping.replay_failed');
          return c.json({ error: 'Messages are unavailable' }, 503);
        }
      }
      const messageId = (body as { messageId?: unknown }).messageId;
      if (typeof messageId !== 'string' || !MESSAGE_ID_RE.test(messageId)) {
        return c.json({ error: 'Invalid body' }, 400);
      }
      let message;
      try {
        message = await deps.store.getById(messageId);
      } catch {
        logEvent('debug.spend_ping.failed', { messageId });
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      if (message === undefined) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (message.deletedAt !== null) {
        return c.json({ error: 'Message is hidden' }, 409);
      }
      if (message.parentId !== null) {
        return c.json({ error: 'Replies are not paid' }, 409);
      }
      if (message.accountId === null) {
        return c.json({ error: 'Account not found' }, 404);
      }
      let account;
      try {
        account = await deps.auth.getAccount(message.accountId);
      } catch {
        logEvent('debug.spend_ping.failed', { messageId });
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      if (account === undefined) {
        return c.json({ error: 'Account not found' }, 404);
      }
      if (account.profileMessageId === message.id) {
        return c.json({ error: 'Profile notes are not paid' }, 409);
      }
      const address = receivingAddress(account, deps.lnurlServer)?.address ?? null;
      if (address === null) {
        return c.json({ error: 'No Lightning address' }, 409);
      }
      const day = utcDayKey(message.createdAt.getTime());
      let payout;
      try {
        payout = await loadPayoutEligibility(
          deps.fundingStore ?? new InMemoryFundingStore(),
          deps.auth,
          account,
          deps.now(),
          deps.recoveryShareRequiredFrom ?? null,
          deps.walletTransfers,
          day,
          undefined,
          {
            ...(deps.rosterStore === undefined ? {} : { roster: deps.rosterStore }),
            ...(deps.fxSpotStore === undefined ? {} : { fxSpot: deps.fxSpotStore }),
            address,
          },
        );
      } catch {
        logEvent('debug.spend_ping.failed', { messageId });
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
      const grant = payout.grant;
      if (!payout.eligible) {
        logEvent('debug.spend_ping.skipped', { messageId, reason: 'not_eligible' });
        return c.json({ error: 'Not eligible' }, 403);
      }
      if (!(
        message.hasPhoto === true ||
        message.hasVideo === true ||
        Number(message.photoCount) > 0
      )) {
        logEvent('debug.spend_ping.skipped', { messageId, reason: 'no_media' });
        return c.json({ error: 'Message has no media' }, 409);
      }
      if (day > utcDayKey(deps.now())) {
        return c.json({ error: 'Message is not from today' }, 409);
      }
      const pingOnDay = deps.spendPing.pingOnDay;
      if (pingOnDay === undefined) {
        return c.json({ error: 'Spend ping is not configured' }, 503);
      }
      try {
        const outcome = await pingOnDay.call(
          deps.spendPing,
          address,
          message.id,
          day,
          effectiveStatus(grant, deps.now()),
        );
        if (outcome.status === 'accepted') {
          logEvent('debug.spend_ping.sent', { messageId });
          return c.json({ messageId, status: 'accepted' }, 202);
        }
        if (outcome.status === 'skipped') {
          return c.json({ messageId, status: 'skipped', reason: outcome.reason }, 200);
        }
        logEvent('debug.spend_ping.failed', { messageId });
        return c.json({ error: 'Messages are unavailable' }, 503);
      } catch {
        logEvent('debug.spend_ping.failed', { messageId });
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .get('/welcome-sweep', requireOperator('read', deps), async (c) => {
      try {
        const candidates = await welcomeSweepCandidates({
          auth: deps.auth,
          messages: deps.store,
          gifts: deps.giftStore,
          lnurlServer: deps.lnurlServer,
        });
        logEvent('debug.welcome_sweep.listed', { count: candidates.length });
        return c.json(
          {
            enabled: deps.welcomeSweep.enabled,
            spendPing: deps.spendPing !== undefined,
            wouldPing: candidates.map(({ accountId, username, messageId }) => ({
              accountId,
              username,
              messageId,
            })),
          },
          200,
        );
      } catch {
        logEvent('debug.welcome_sweep.list_failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    })
    .put('/welcome-sweep', requireOperator('write', deps), async (c) => {
      const parsed = welcomeSweepBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'Expected a JSON body with an "enabled" boolean' }, 400);
      }
      deps.welcomeSweep.enabled = parsed.data.enabled;
      logEvent('debug.welcome_sweep.set', { enabled: parsed.data.enabled });
      return c.json({ enabled: deps.welcomeSweep.enabled }, 200);
    })
    .get('/zap-ingests', requireOperator('read', deps), async (c) => {
      try {
        const ingests = await deps.store.listZapIngests(DEBUG_LIST_LIMIT);
        logEvent('debug.zap_ingests.listed', { count: ingests.length });
        return c.json({ ingests: ingests.map(serializeIngest) }, 200);
      } catch {
        logEvent('debug.zap_ingests.list_failed');
        return c.json({ error: 'Messages are unavailable' }, 503);
      }
    });
}
