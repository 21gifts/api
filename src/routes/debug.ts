import { Hono } from 'hono';
import type { OperatorLogin } from '@/lib/operator-login';
import { z } from 'zod';
import {
  EMPTY_DEBUG_NOSTR,
  debugNostrFieldsFromListRow,
  serializeDebugAccount,
  serializeDebugAccountDetail,
} from '@/lib/auth/account-json';
import { randomHex } from '@/lib/auth/hex';
import { ROLE_ORDER } from '@/lib/auth/roles';
import { sqlState } from '@/lib/auth/sql';
import { ensureProfileMessage } from '@/lib/auth/profile-message';
import { issueSession } from '@/lib/auth/service';
import type { Account, AccountRole, AuthStore, HeldShareBoxLink } from '@/lib/auth/store';
import { isWrongAccount, WRONG_ACCOUNT_ERROR } from '@/lib/auth/wrong-account';
import { requireOperator } from '@/lib/operator';
import type { LnurlServerConfig } from '@/lib/config';
import { logEvent } from '@/lib/log';
import type { MessageStore } from '@/lib/message-store';
import { normalizeDisplayName } from '@/lib/name';
import { allocateNip05Local } from '@/lib/nip05';
import { normalizeUsername, usernameFromDisplayName } from '@/lib/username';
import type { ConversationStore } from '@/lib/conversation-store';
import type { NotificationStore } from '@/lib/notification-store';
import type { PushStore } from '@/lib/push-store';
import { mergeAccounts, type MergeDb } from '@/lib/account-merge';
import { MESSAGE_ID_RE } from '@/routes/messages';

/**
 * Operator debug surface for registered accounts.
 * Authenticated by an operator key token of the SSH key login (Bearer), not by an end-user session.
 * Exposes `GET /` (list), `GET /:id` (detail with nested auth rows),
 * `GET /:id/held-shares` (held-share boxes the account keeps and those
 * labeled with it, never a ciphertext),
 * `POST /` (provision), `PATCH /:id`
 * (set role, username alone, the official platform flag, or sessionRefused),
 * `POST /:id/session` (mint a member bearer), and `POST /merge` (fold accounts).
 */

/** Collaborators the debug routes need. */
export interface DebugRouteDeps {
  /** Shared auth persistence port. */
  store: AuthStore;
  /** SSH key login whose short-lived tokens this route accepts. */
  operatorLogin?: OperatorLogin | undefined;
  /** LNURL server config for each account's receiving address; omitted → none. */
  lnurlServer?: LnurlServerConfig;
  /**
   * Private-message store. When set, `PATCH platform: true` points every
   * member→platform thread at the new official account.
   */
  conversationStore?: ConversationStore;
  /** Forum store for profile notes after provisioned name writes. */
  messageStore?: MessageStore;
  /** Optional push outbox for profile-note create. */
  pushStore?: PushStore;
  /** Optional in-app notification store for profile-note create. */
  notificationStore?: NotificationStore;
  /** Clock for minted debug sessions. Defaults to `Date.now`. */
  now?: () => number;
  /** Reserved-connection transaction port for `POST /merge`. */
  mergeDb?: MergeDb;
  /** Called once a name, a username, the platform flag, or a merge is stored: public lists show the names. */
  onNameChange?: () => void;
}

/**
 * Args for {@link ensureProfileMessage} during debug provision.
 *
 * @param deps - Debug collaborators (message store required at the call site).
 * @param account - Account that just received a name.
 * @param now - Clock.
 * @returns Helper input, including push and notifications when configured.
 */
function profileEnsureArgs(
  deps: DebugRouteDeps & { messageStore: MessageStore },
  account: Account,
  now: () => number,
): Parameters<typeof ensureProfileMessage>[0] {
  return {
    auth: deps.store,
    messages: deps.messageStore,
    account,
    now,
    ...(deps.pushStore === undefined ? {} : { pushStore: deps.pushStore }),
    ...(deps.notificationStore === undefined ? {} : { notifications: deps.notificationStore }),
    /* v8 ignore next -- createApp always injects conversationStore */
    ...(deps.conversationStore === undefined ? {} : { conversations: deps.conversationStore }),
  };
}

/**
 * Pick a unique provision username from the display name.
 *
 * Prefers {@link usernameFromDisplayName} when free; otherwise
 * {@link allocateNip05Local} then {@link normalizeUsername}. Returns
 * `null` when normalisation fails (create/update still proceeds).
 *
 * @param name - Display name already stored or about to be stored.
 * @param id - Account id.
 * @param taken - Usernames reserved in this pass.
 * @returns A valid handle, or `null`.
 */
function provisionUsername(name: string, id: string, taken: Set<string>): string | null {
  const derived = usernameFromDisplayName(name);
  if (derived !== null && !taken.has(derived)) {
    return derived;
  }
  return normalizeUsername(allocateNip05Local(name, id, taken));
}

/** Body schema for operator role, username alone, platform flag, and session refusal. */
const patchBody = z
  .object({
    role: z.enum(ROLE_ORDER as [AccountRole, ...AccountRole[]]).optional(),
    username: z.string().optional(),
    platform: z.boolean().optional(),
    sessionRefused: z.boolean().optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.role !== undefined ||
      body.username !== undefined ||
      body.platform !== undefined ||
      body.sessionRefused !== undefined,
  )
  .refine(
    (body) =>
      body.username === undefined ||
      (body.role === undefined && body.platform === undefined && body.sessionRefused === undefined),
  );

/** One row in the operator provision body. Unknown keys are refused. */
const provisionAccountRow = z
  .object({
    name: z.string().trim().min(1).max(80),
    username: z.string().optional(),
  })
  .strict();

/** Body schema for operator account provisioning. */
const provisionBody = z.object({
  accounts: z.array(provisionAccountRow).min(1).max(100),
});

/** Body schema for folding one account into another. */
const mergeBody = z.object({
  from: z.string().regex(MESSAGE_ID_RE),
  into: z.string().regex(MESSAGE_ID_RE),
  verify: z.enum(['from', 'into']).default('into'),
});

/**
 * Build the `/debug/accounts` route group.
 *
 * @param deps - Store, optional key login, optional `lnurlServer` for the receiving address, optional `conversationStore`, optional `now`.
 * @returns A Hono app exposing `GET /`, `GET /:id`, `GET /:id/held-shares`, `POST /`, `PATCH /:id`, `POST /:id/session`, and `POST /merge`.
 */
export function debugRoutes(deps: DebugRouteDeps): Hono {
  return new Hono()
    .use('*', requireOperator('read', deps))
    .post('/merge', requireOperator('admin', deps), async (c) => {
      const parsed = mergeBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'Expected a JSON body with "from" and "into"' }, 400);
      }
      if (deps.mergeDb === undefined) {
        return c.json({ error: 'Merge is unavailable' }, 503);
      }
      const { from, into, verify } = parsed.data;
      try {
        const result = await mergeAccounts(deps.mergeDb, { from, into, verify });
        if (!result.ok) {
          if (result.error === 'same_account') {
            return c.json({ error: 'Cannot merge an account into itself' }, 409);
          }
          if (result.error === 'not_found') {
            return c.json({ error: 'Not found' }, 404);
          }
          if (result.error === 'platform') {
            return c.json({ error: 'Cannot merge the platform account' }, 409);
          }
          if (result.error === 'shop_payment_open') {
            return c.json({ error: 'A payment is already open' }, 409);
          }
          if (result.error === 'welcome_invoice_open') {
            return c.json({ error: 'Welcome invoice already open' }, 409);
          }
          if (result.error === 'repayment_unavailable') {
            return c.json({ error: 'Repayment history is unavailable' }, 409);
          }
          return c.json({ error: 'Both accounts have a funding grant' }, 409);
        }
        deps.onNameChange?.();
        logEvent('debug.accounts.merged', { from, into, messages: result.messages });
        return c.json({ into, deleted: from, messages: result.messages }, 200);
      } catch (error) {
        const state = sqlState(error);
        logEvent(
          'debug.accounts.merge_failed',
          state === null ? { from, into } : { from, into, sqlState: state },
        );
        return c.json({ error: 'Merge is unavailable' }, 503);
      }
    })
    .get('/', requireOperator('read', deps), async (c) => {
      const accounts = await deps.store.listAccounts();
      const nostrById = new Map(
        (await deps.store.listNostrKeys()).map((row) => [
          row.accountId,
          debugNostrFieldsFromListRow(row),
        ]),
      );
      logEvent('debug.accounts.listed', { count: accounts.length });
      return c.json(
        {
          accounts: accounts.map((a) =>
            serializeDebugAccount(a, nostrById.get(a.id) ?? EMPTY_DEBUG_NOSTR, deps.lnurlServer),
          ),
        },
        200,
      );
    })
    .get('/:id', requireOperator('read', deps), async (c) => {
      const id = c.req.param('id');
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const account = await deps.store.getAccount(id);
      if (account === undefined) {
        return c.json({ error: 'Not found' }, 404);
      }
      const nostrRows = await deps.store.listNostrKeys();
      const nostr = debugNostrFieldsFromListRow(nostrRows.find((row) => row.accountId === id));
      const [passkeys, sessions, passkeyChallenges] = await Promise.all([
        deps.store.listPasskeyCredentials(),
        deps.store.listSessions(),
        deps.store.listPasskeyChallenges(),
      ]);
      logEvent('debug.accounts.shown', { accountId: id });
      return c.json(
        serializeDebugAccountDetail(
          account,
          nostr,
          {
            passkeys: passkeys.filter((row) => row.accountId === id),
            sessions: sessions.filter((row) => row.accountId === id),
            passkeyChallenges: passkeyChallenges.filter((row) => row.accountId === id),
          },
          deps.lnurlServer,
        ),
        200,
      );
    })
    .get('/:id/held-shares', requireOperator('read', deps), async (c) => {
      const id = c.req.param('id').toLowerCase();
      if (!MESSAGE_ID_RE.test(id)) {
        return c.json({ error: 'Not found' }, 404);
      }
      if ((await deps.store.getAccount(id)) === undefined) {
        return c.json({ error: 'Not found' }, 404);
      }
      const links = await deps.store.listHeldShareBoxLinks(id);
      const serialize = (link: HeldShareBoxLink): Record<string, unknown> => ({
        boxId: link.id,
        holderAccountId: link.holderAccountId,
        ownerAccountId: link.ownerAccountId,
        createdAt: new Date(link.createdAt).toISOString(),
      });
      logEvent('debug.accounts.held_shares.shown', {
        accountId: id,
        holds: links.holds.length,
        heldBy: links.heldBy.length,
      });
      return c.json(
        {
          accountId: id,
          holds: links.holds.map(serialize),
          heldBy: links.heldBy.map(serialize),
          unlabeledElsewhere: links.unlabeledElsewhere,
        },
        200,
      );
    })
    .post('/', requireOperator('write', deps), async (c) => {
      const parsed = provisionBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'Expected a JSON body with an "accounts" array' }, 400);
      }
      const rows: Array<{ name: string; username: string | null }> = [];
      for (const raw of parsed.data.accounts) {
        const name = normalizeDisplayName(raw.name);
        const username = raw.username === undefined ? null : normalizeUsername(raw.username);
        if (name === null || (raw.username !== undefined && username === null)) {
          return c.json({ error: 'Expected a JSON body with an "accounts" array' }, 400);
        }
        rows.push({ name, username });
      }
      let created = 0;
      let updated = 0;
      const results: Array<{
        name: string;
        username: string | null;
        viewKey: string;
        created: boolean;
      }> = [];
      const clock = deps.now ?? Date.now;
      const taken = new Set<string>();
      for (const existing of await deps.store.listAccounts()) {
        const raw = existing.username;
        if (raw === null || raw === undefined) {
          continue;
        }
        const needle = raw.trim().toLowerCase();
        if (needle !== '') {
          taken.add(needle);
        }
      }
      for (const row of rows) {
        const existing =
          row.username === null ? undefined : await deps.store.getAccountByUsername(row.username);
        if (existing !== undefined) {
          const named: Account = { ...existing, name: row.name };
          const nameChanges = existing.name !== row.name;
          await deps.store.updateAccount(named);
          if (nameChanges) {
            deps.onNameChange?.();
          }
          if (deps.messageStore !== undefined) {
            await ensureProfileMessage(
              profileEnsureArgs({ ...deps, messageStore: deps.messageStore }, named, clock),
            );
          }
          updated += 1;
          results.push({
            name: row.name,
            username: row.username,
            viewKey: named.viewKey,
            created: false,
          });
          continue;
        }
        const viewKey = randomHex(32);
        const id = crypto.randomUUID();
        const username = row.username ?? provisionUsername(row.name, id, taken);
        if (username !== null) {
          taken.add(username);
        }
        await deps.store.createAccount({
          id,
          linkingKey: null,
          role: 'basis',
          name: row.name,
          location: null,
          forumLawsDismissed: false,
          walletIntroSeen: false,
          viewKey,
          createdAt: clock(),
          rulesAgreedAt: null,
          nameSkippedAt: null,
          lightningAddressSkippedAt: null,
          profileMessageId: null,
          username,
        });
        const stored = await deps.store.getAccount(id);
        /* v8 ignore next 3 -- a fresh id, view key, and free username are refused only by a concurrent writer */
        if (stored === undefined) {
          return c.json({ error: 'Could not save the account' }, 500);
        }
        if (deps.messageStore !== undefined) {
          await ensureProfileMessage(
            profileEnsureArgs({ ...deps, messageStore: deps.messageStore }, stored, clock),
          );
        }
        created += 1;
        results.push({
          name: row.name,
          username,
          viewKey: stored.viewKey,
          created: true,
        });
      }
      logEvent('debug.accounts.provisioned', { created, updated });
      return c.json({ accounts: results }, 200);
    })
    .patch('/:id', requireOperator('admin', deps), async (c) => {
      const parsed = patchBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          {
            error:
              'Expected a JSON body with a "role" string, "username" string, platform boolean, and/or sessionRefused boolean',
          },
          400,
        );
      }
      const username =
        parsed.data.username === undefined ? undefined : normalizeUsername(parsed.data.username);
      if (username === null) {
        return c.json(
          {
            error: 'Username must be 1–32 characters of a-z, 0-9, hyphen, underscore, or dot',
          },
          400,
        );
      }
      const existing = await deps.store.getAccount(c.req.param('id'));
      if (existing === undefined) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (username !== undefined && existing.isPlatform === true) {
        return c.json({ error: 'The platform account cannot be renamed' }, 409);
      }
      if (username !== undefined) {
        const owner = await deps.store.getAccountByUsername(username);
        if (owner !== undefined && owner.id !== existing.id) {
          return c.json({ error: 'Username is already in use' }, 409);
        }
      }
      const roleAfter = parsed.data.role ?? existing.role;
      const platformAfter = parsed.data.platform ?? existing.isPlatform === true;
      if (roleAfter === 'fond' && platformAfter) {
        return c.json(
          {
            error:
              parsed.data.role === 'fond' && existing.isPlatform === true
                ? 'The platform account cannot be fond'
                : 'The fond role cannot be the platform account',
          },
          parsed.data.role === 'fond' && existing.isPlatform === true ? 409 : 400,
        );
      }
      const updated = { ...existing };
      let renamedTo: string | undefined;
      if (username !== undefined) {
        const usernameChanges = existing.username !== username;
        const renamed = await deps.store.renameUsername(existing.id, username);
        if (!renamed.ok) {
          return renamed.reason === 'taken'
            ? c.json({ error: 'Username is already in use' }, 409)
            : c.json({ error: 'Not found' }, 404);
        }
        if (usernameChanges) {
          deps.onNameChange?.();
        }
        updated.username = username;
        renamedTo = username;
      }
      if (parsed.data.role !== undefined) {
        updated.role = parsed.data.role;
      }
      if (parsed.data.platform !== undefined) {
        updated.isPlatform = parsed.data.platform;
      }
      const shouldUpdateAccount =
        parsed.data.role !== undefined || parsed.data.platform !== undefined;
      if (shouldUpdateAccount) {
        const shownChanges =
          roleAfter !== existing.role || platformAfter !== (existing.isPlatform === true);
        await deps.store.updateAccount(updated);
        // The platform account is never named, and the role decides whether the Fond is shown.
        if (shownChanges) {
          deps.onNameChange?.();
        }
      }
      if (parsed.data.sessionRefused !== undefined) {
        const flagged = await deps.store.setSessionRefused(updated.id, parsed.data.sessionRefused);
        if (flagged !== undefined) {
          updated.sessionRefused = flagged.sessionRefused === true;
        }
      }
      if (parsed.data.role !== undefined) {
        logEvent('debug.accounts.role_set', { accountId: updated.id, role: updated.role });
      }
      if (renamedTo !== undefined) {
        logEvent('debug.accounts.username_renamed', {
          accountId: updated.id,
          username: renamedTo,
        });
      }
      if (parsed.data.platform !== undefined) {
        logEvent('debug.accounts.platform_set', {
          accountId: updated.id,
          platform: updated.isPlatform === true,
        });
      }
      if (parsed.data.sessionRefused !== undefined) {
        logEvent('debug.accounts.session_refused_set', {
          accountId: updated.id,
          sessionRefused: updated.sessionRefused === true,
        });
      }
      if (parsed.data.platform === true && deps.conversationStore !== undefined) {
        await deps.conversationStore.retargetMemberPlatform(updated.id);
      }
      const nostr = debugNostrFieldsFromListRow(
        (await deps.store.listNostrKeys()).find((row) => row.accountId === updated.id),
      );
      return c.json(serializeDebugAccount(updated, nostr, deps.lnurlServer), 200);
    })
    .post('/:id/session', requireOperator('admin', deps), async (c) => {
      const existing = await deps.store.getAccount(c.req.param('id'));
      if (existing === undefined) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (isWrongAccount(existing)) {
        return c.json({ error: WRONG_ACCOUNT_ERROR }, 403);
      }
      const now = deps.now ?? Date.now;
      try {
        const minted = await issueSession(deps.store, now(), existing);
        logEvent('debug.accounts.session_minted', { accountId: existing.id });
        return c.json({ token: minted.token }, 200);
      } catch (error) {
        if (error instanceof Error && error.message === WRONG_ACCOUNT_ERROR) {
          return c.json({ error: WRONG_ACCOUNT_ERROR }, 403);
        }
        throw error;
      }
    });
}
