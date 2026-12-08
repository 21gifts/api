import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { InMemoryAuthStore } from '@/lib/auth/store';
import { CHALLENGE_TTL_MS } from '@/lib/config';
import type { WebAuthnRuntimeConfig } from '@/lib/config';
import {
  credentialIdFrom,
  finishPasskeyAuthentication,
  finishPasskeyRecovery,
  finishPasskeyRegistration,
  finishPasskeyReplace,
  finishPasskeySeed,
  RECOVERY_PENDING_ERROR,
  startPasskeyAuthentication,
  startPasskeyClaim,
  startPasskeyRecovery,
  startPasskeyRegistration,
  startPasskeyReplace,
  startPasskeySeed,
} from '@/lib/auth/passkey';
import { RECOVERY_SETTLE_AFTER_MS } from '@/lib/auth/recovery';
import * as authService from '@/lib/auth/service';
import { WRONG_ACCOUNT_ERROR } from '@/lib/auth/wrong-account';
import { accountSetup } from '@/lib/auth/account-setup';
import { LOGINS_CLOSED_ERROR } from '@/lib/login-gate';
import type { FetchFn } from '@/lib/lnurlp';
import { SimpleWebAuthnPasskeyCeremony } from '@/lib/auth/webauthn';
import { FakePasskeyCeremony, RECOVERY_CREDENTIAL_ID } from '@/__tests__/helpers/fake-passkey';
import { recoveryMessage } from '@/lib/recovery-signature';
import {
  PINNED,
  PINNED_PRIVATE_KEYS,
  RECOVERY_USERNAME,
  STAGED_CHALLENGE_ID,
  lookupHolds,
  lookupUserNotFound,
  scriptedLnurlFetch,
  seedPinnedAccount,
  seedRecoverableAccount,
  signCompact,
  stagePendingRecovery,
} from '@/__tests__/helpers/recovery';
import { LNURL_SERVER } from '@/__tests__/helpers/wallet-lnurl';

const T0 = 1_000_000;
const REFUSED_ID = '00000000-0000-4000-8000-0000000000ff';
const CONFIG: WebAuthnRuntimeConfig = {
  rpId: 'localhost',
  rpName: '21.gifts',
  expectedOrigins: ['http://localhost:3000'],
};
const ORIGIN = 'http://localhost:3000';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('credentialIdFrom', () => {
  it('returns null for non-objects and missing ids', () => {
    expect(credentialIdFrom(null)).toBeNull();
    expect(credentialIdFrom('x')).toBeNull();
    expect(credentialIdFrom({})).toBeNull();
    expect(credentialIdFrom({ id: 1 })).toBeNull();
    expect(credentialIdFrom({ id: '' })).toBeNull();
  });

  it('returns a non-empty id string', () => {
    expect(credentialIdFrom({ id: 'cred-1' })).toBe('cred-1');
  });
});

describe('passkey registration', () => {
  it('creates an account with linkingKey null', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(finish.value.account.linkingKey).toBeNull();
    expect(finish.value.account.viewKey).toMatch(/^[0-9a-f]{64}$/);
    expect(finish.value.account.walletRequired).toBe(true);
    expect(finish.value.account.walletBackupSeenAt).toBeNull();
    expect((await store.getPasskeyCredential('cred-1'))?.accountId).toBe(finish.value.account.id);
    expect((await store.getAccount(finish.value.account.id))?.walletRequired).toBe(true);
  });

  it('generates a Nostr key when a KEK is provided', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const kek = new Uint8Array(32).fill(9);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
      { kek },
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(await store.getNostrPublicKey(finish.value.account.id)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects an expired registration challenge', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0 + CHALLENGE_TTL_MS + 1,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: 'Challenge expired' });
  });

  it('rejects a register challenge with a null pending account id', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    await store.createPasskeyChallenge({
      id: 'ch',
      type: 'register',
      challenge: 'test-challenge',
      accountId: null,
      consumed: false,
      createdAt: T0,
    });
    const finish = await finishPasskeyRegistration(store, ceremony, CONFIG, T0, ORIGIN, 'ch', {
      test: 'ok',
    });
    expect(finish).toEqual({ ok: false, error: 'Unknown or expired challenge' });
  });

  it('rejects a duplicate credential id', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const first = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    await finishPasskeyRegistration(store, ceremony, CONFIG, T0, ORIGIN, first.challengeId, {
      test: 'ok',
    });
    const second = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      second.challengeId,
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
  });

  it('rejects register finish when consume loses the race', async () => {
    class RaceStore extends InMemoryAuthStore {
      override async updatePasskeyChallenge(): Promise<boolean> {
        return false;
      }
    }
    const store = new RaceStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: 'Challenge already used' });
  });

  it('rejects register finish when the credential id is already stored', async () => {
    class DupStore extends InMemoryAuthStore {
      override async createFirstPasskeyCredential(): Promise<boolean> {
        return false;
      }
    }
    const store = new DupStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
    const pending = await store.getPasskeyChallenge(begin.challengeId);
    expect(pending?.accountId).toEqual(expect.any(String));
    expect(await store.getAccount(pending?.accountId ?? '')).toBeUndefined();
  });

  it('puts the requested name on registration options and the challenge', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0, 'ada');
    const challenge = await store.getPasskeyChallenge(begin.challengeId);
    expect(challenge?.requestedName).toBe('ada');
    const options = begin.options as {
      user: { id: string; name: string; displayName: string };
    };
    expect(options.user.name).toBe('ada');
    expect(options.user.displayName).toBe('ada');
    expect(options.user.id).toBe(challenge?.accountId);
    expect(options.user.id).not.toBe('ada');
  });

  it('keeps nameless registration when the fifth argument is omitted', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const challenge = await store.getPasskeyChallenge(begin.challengeId);
    expect(challenge?.requestedName).toBeNull();
    const options = begin.options as {
      user: { id: string; name: string; displayName: string };
    };
    expect(options.user.displayName).toBe('21.gifts');
    expect(options.user.name).toBe(challenge?.accountId);
    expect(options.user.id).toBe(challenge?.accountId);
  });

  it('creates a nameless account with name null and no username', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(finish.value.account.name).toBeNull();
    expect(finish.value.account.username).toBeUndefined();
    const stored = await store.getAccount(finish.value.account.id);
    expect(stored?.name).toBeNull();
    expect(stored?.username).toBeUndefined();
    expect(stored).toBeDefined();
    if (!stored) {
      return;
    }
    expect(stored.nameSkippedAt).toBeNull();
    expect(accountSetup(stored)).toBe('name');
  });

  it('refuses finish when the stored requested name is no longer valid', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    await store.createPasskeyChallenge({
      id: 'ch',
      type: 'register',
      challenge: 'test-challenge',
      accountId: 'pending',
      consumed: false,
      createdAt: T0,
      requestedName: '!!!',
    });
    const finish = await finishPasskeyRegistration(store, ceremony, CONFIG, T0, ORIGIN, 'ch', {
      test: 'ok',
    });
    expect(finish).toEqual({
      ok: false,
      error: 'Username must be 1–32 characters of a-z, 0-9, hyphen, underscore, or dot',
    });
    expect(await store.getPasskeyCredential('cred-1')).toBeUndefined();
    expect(await store.getAccount('pending')).toBeUndefined();
  });

  it('refuses finish when createAccount does not persist a named account', async () => {
    class SwallowStore extends InMemoryAuthStore {
      override async createAccount(): Promise<void> {
        return;
      }
    }
    const store = new SwallowStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0, 'ada');
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: 'Username is already in use' });
    expect(await store.getPasskeyCredential('cred-1')).toBeUndefined();
    expect(await store.listSessions()).toEqual([]);
    const pending = await store.getPasskeyChallenge(begin.challengeId);
    expect(await store.getAccount(pending?.accountId ?? '')).toBeUndefined();
  });
});

describe('passkey claim', () => {
  const VIEW_KEY = 'a'.repeat(64);

  async function provisionedStore(): Promise<InMemoryAuthStore> {
    const store = new InMemoryAuthStore();
    await store.createAccount({
      id: 'provisioned',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: VIEW_KEY,
      createdAt: T0,
      rulesAgreedAt: null,
    });
    return store;
  }

  it('returns not-found for a malformed viewKey', async () => {
    const result = await startPasskeyClaim(
      new InMemoryAuthStore(),
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      'not-a-key',
    );
    expect(result).toEqual({ ok: false, error: 'This profile could not be found.' });
  });

  it('returns not-found for an unknown viewKey', async () => {
    const result = await startPasskeyClaim(
      new InMemoryAuthStore(),
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      'b'.repeat(64),
    );
    expect(result).toEqual({ ok: false, error: 'This profile could not be found.' });
  });

  it('refuses claim begin when the account already has a passkey', async () => {
    const store = await provisionedStore();
    await store.createPasskeyCredential({
      credentialId: 'cred-existing',
      publicKey: new Uint8Array([1]),
      signCount: 0,
      accountId: 'provisioned',
      createdAt: T0,
    });
    const result = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(result).toEqual({ ok: false, error: 'This profile already has a passkey' });
  });

  it('uses a fallback display name when the provisioned account has no name', async () => {
    const store = new InMemoryAuthStore();
    await store.createAccount({
      id: 'provisioned',
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: VIEW_KEY,
      createdAt: T0,
      rulesAgreedAt: null,
    });
    const result = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const options = result.value.options as { user: { displayName: string } };
    expect(options.user.displayName).toBe('21.gifts');
  });

  it('begins claim with the existing account id and display name', async () => {
    const store = await provisionedStore();
    const result = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const options = result.value.options as {
      user: { id: string; name: string; displayName: string };
    };
    expect(options.user.id).toBe('provisioned');
    expect(options.user.name).toBe('provisioned');
    expect(options.user.displayName).toBe('Ada');
    expect((await store.getPasskeyChallenge(result.value.challengeId))?.accountId).toBe(
      'provisioned',
    );
  });

  it('finish after claim keeps name, viewKey, and id', async () => {
    const store = await provisionedStore();
    const begin = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(begin.ok).toBe(true);
    if (!begin.ok) {
      return;
    }
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      begin.value.challengeId,
      { test: 'ok' },
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(finish.value.account).toMatchObject({
      id: 'provisioned',
      name: 'Ada',
      viewKey: VIEW_KEY,
      walletRequired: true,
    });
    expect(finish.value.account.walletBackupSeenAt).toBeUndefined();
    expect((await store.listAccounts()).map((row) => row.id)).toEqual(['provisioned']);
  });

  it('sets walletRequired on claim without clearing a seen backup', async () => {
    const store = await provisionedStore();
    const existing = await store.getAccount('provisioned');
    expect(existing).toBeDefined();
    expect(await store.markWalletBackupSeen('provisioned', 99)).toMatchObject({
      wrote: true,
      account: { walletBackupSeenAt: 99 },
    });
    const begin = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(begin.ok).toBe(true);
    if (!begin.ok) {
      return;
    }
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      begin.value.challengeId,
      { test: 'ok' },
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(finish.value.account.walletRequired).toBe(true);
    expect(finish.value.account.walletBackupSeenAt).toBe(99);
    expect((await store.getAccount('provisioned'))?.walletBackupSeenAt).toBe(99);
  });

  it('does not delete a provisioned account when credential insert races', async () => {
    class DupStore extends InMemoryAuthStore {
      override async createFirstPasskeyCredential(): Promise<boolean> {
        return false;
      }
    }
    const store = new DupStore();
    await store.createAccount({
      id: 'provisioned',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: VIEW_KEY,
      createdAt: T0,
      rulesAgreedAt: null,
    });
    const begin = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(begin.ok).toBe(true);
    if (!begin.ok) {
      return;
    }
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      begin.value.challengeId,
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
    expect(await store.getAccount('provisioned')).toMatchObject({
      id: 'provisioned',
      name: 'Ada',
      viewKey: VIEW_KEY,
    });
  });

  it('rejects claim finish when a passkey appeared after begin', async () => {
    const store = await provisionedStore();
    const begin = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(begin.ok).toBe(true);
    if (!begin.ok) {
      return;
    }
    await store.createPasskeyCredential({
      credentialId: 'cred-existing',
      publicKey: new Uint8Array([1]),
      signCount: 0,
      accountId: 'provisioned',
      createdAt: T0,
    });
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      begin.value.challengeId,
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
  });

  it('mints a Nostr key on claim when a KEK is provided', async () => {
    const store = await provisionedStore();
    const begin = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(begin.ok).toBe(true);
    if (!begin.ok) {
      return;
    }
    const kek = new Uint8Array(32).fill(3);
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      begin.value.challengeId,
      { test: 'ok' },
      { kek },
    );
    expect(finish.ok).toBe(true);
    expect(await store.getNostrPublicKey('provisioned')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('still issues a claim session when Nostr keygen fails', async () => {
    const store = await provisionedStore();
    const begin = await startPasskeyClaim(store, new FakePasskeyCeremony(), CONFIG, T0, VIEW_KEY);
    expect(begin.ok).toBe(true);
    if (!begin.ok) {
      return;
    }
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      begin.value.challengeId,
      { test: 'ok' },
      {
        kek: new Uint8Array(32).fill(3),
        keygen: {
          generateSecretKey: (): never => {
            throw new Error('no entropy');
          },
        },
      },
    );
    expect(finish.ok).toBe(true);
    expect(await store.getNostrPublicKey('provisioned')).toBeUndefined();
  });

  it('refuses a sessionRefused account before binding a credential', async () => {
    const store = new InMemoryAuthStore();
    await store.createAccount({
      id: REFUSED_ID,
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: VIEW_KEY,
      createdAt: T0,
      rulesAgreedAt: null,
      sessionRefused: true,
    });
    await store.createPasskeyChallenge({
      id: 'ch',
      type: 'register',
      challenge: 'test-challenge',
      accountId: REFUSED_ID,
      consumed: false,
      createdAt: T0,
    });
    const createSession = vi.spyOn(store, 'createSession');
    const createFirst = vi.spyOn(store, 'createFirstPasskeyCredential');
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      'ch',
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: WRONG_ACCOUNT_ERROR });
    expect(createSession).not.toHaveBeenCalled();
    expect(createFirst).not.toHaveBeenCalled();
  });

  it('maps a concurrent refuse during first credential insert to the wrong-account error', async () => {
    const store = new InMemoryAuthStore();
    await store.createAccount({
      id: REFUSED_ID,
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: VIEW_KEY,
      createdAt: T0,
      rulesAgreedAt: null,
    });
    await store.createPasskeyChallenge({
      id: 'ch',
      type: 'register',
      challenge: 'test-challenge',
      accountId: REFUSED_ID,
      consumed: false,
      createdAt: T0,
    });
    vi.spyOn(store, 'createFirstPasskeyCredential').mockImplementation(async () => {
      await store.setSessionRefused(REFUSED_ID, true);
      return false;
    });
    const finish = await finishPasskeyRegistration(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      ORIGIN,
      'ch',
      { test: 'ok' },
    );
    expect(finish).toEqual({ ok: false, error: WRONG_ACCOUNT_ERROR });
    expect(await store.getPasskeyCredential('cred-1')).toBeUndefined();
  });
});

describe('passkey authentication', () => {
  async function seed(): Promise<{
    store: InMemoryAuthStore;
    ceremony: FakePasskeyCeremony;
    accountId: string;
  }> {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    if (!finish.ok) {
      throw new Error('seed register failed');
    }
    return { store, ceremony, accountId: finish.value.account.id };
  }

  it('issues a session and bumps signCount', async () => {
    const { store, ceremony, accountId } = await seed();
    const tryCreateSession = vi.spyOn(store, 'tryCreateSession');
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok', id: 'cred-1' },
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(finish.value.account.id).toBe(accountId);
    expect((await store.getPasskeyCredential('cred-1'))?.signCount).toBe(1);
    expect(tryCreateSession).toHaveBeenCalledWith(expect.objectContaining({ accountId }), {
      passkeyCredentialId: 'cred-1',
    });
  });

  it('ensures a Nostr key on authenticate when a KEK is provided', async () => {
    const { store, ceremony, accountId } = await seed();
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const kek = new Uint8Array(32).fill(3);
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok', id: 'cred-1' },
      { kek },
    );
    expect(finish.ok).toBe(true);
    expect(await store.getNostrPublicKey(accountId)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects authentication when the account is gone', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId: 'missing',
      createdAt: T0,
    });
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok', id: 'cred-1' },
    );
    expect(finish).toEqual({ ok: false, error: 'Unknown or expired challenge' });
  });

  it('issues a session when signCount stays at 0', async () => {
    const { store, ceremony, accountId } = await seed();
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'zero', id: 'cred-1' },
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(finish.value.account.id).toBe(accountId);
    expect((await store.getPasskeyCredential('cred-1'))?.signCount).toBe(0);
  });

  it('rejects authenticate finish when a zero signCount follows a positive counter', async () => {
    const { store, ceremony } = await seed();
    const beginOk = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finishOk = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      beginOk.challengeId,
      { test: 'ok', id: 'cred-1' },
    );
    expect(finishOk.ok).toBe(true);
    expect((await store.getPasskeyCredential('cred-1'))?.signCount).toBe(1);
    const beginZero = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finishZero = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      beginZero.challengeId,
      { test: 'zero', id: 'cred-1' },
    );
    expect(finishZero).toEqual({ ok: false, error: 'Invalid passkey' });
    expect((await store.getPasskeyCredential('cred-1'))?.signCount).toBe(1);
  });

  it('rejects authenticate finish when signCount CAS loses', async () => {
    const { ceremony } = await seed();
    class RaceStore extends InMemoryAuthStore {
      override async updatePasskeyCredential(): Promise<boolean> {
        return false;
      }
    }
    const store = new RaceStore();
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId: 'acc',
      createdAt: T0,
    });
    await store.createAccount({
      id: 'acc',
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: T0,
      rulesAgreedAt: null,
    });
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok', id: 'cred-1' },
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
  });

  it('rejects authenticate finish when consume loses the race', async () => {
    const { ceremony } = await seed();
    class RaceStore extends InMemoryAuthStore {
      override async updatePasskeyChallenge(): Promise<boolean> {
        return false;
      }
    }
    const store = new RaceStore();
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok', id: 'cred-1' },
    );
    expect(finish).toEqual({ ok: false, error: 'Challenge already used' });
  });

  it('refuses a sessionRefused account before issuing a session', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    await store.createAccount({
      id: REFUSED_ID,
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: T0,
      rulesAgreedAt: null,
      sessionRefused: true,
    });
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId: REFUSED_ID,
      createdAt: T0,
    });
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const createSession = vi.spyOn(store, 'createSession');
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok', id: 'cred-1' },
    );
    expect(finish).toEqual({ ok: false, error: WRONG_ACCOUNT_ERROR });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('maps a concurrent tryCreateSession failure to the wrong-account error', async () => {
    const { store, ceremony } = await seed();
    vi.spyOn(store, 'tryCreateSession').mockResolvedValue(false);
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok', id: 'cred-1' },
    );
    expect(finish).toEqual({ ok: false, error: WRONG_ACCOUNT_ERROR });
  });

  it('rethrows a non-wrong-account issueSession failure', async () => {
    const { store, ceremony } = await seed();
    vi.spyOn(authService, 'issueSession').mockRejectedValue(new Error('disk'));
    const begin = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    await expect(
      finishPasskeyAuthentication(store, ceremony, CONFIG, T0, ORIGIN, begin.challengeId, {
        test: 'ok',
        id: 'cred-1',
      }),
    ).rejects.toThrow('disk');
  });
});

describe('passkey replace', () => {
  async function seed(): Promise<{
    store: InMemoryAuthStore;
    ceremony: FakePasskeyCeremony;
    accountId: string;
  }> {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const begin = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyRegistration(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
    );
    if (!finish.ok) {
      throw new Error('seed register failed');
    }
    return { store, ceremony, accountId: finish.value.account.id };
  }

  it('returns no-passkey when the account has no credential', async () => {
    const store = new InMemoryAuthStore();
    await store.createAccount({
      id: 'provisioned',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: T0,
      rulesAgreedAt: null,
    });
    const account = await store.getAccount('provisioned');
    if (account === undefined) {
      throw new Error('missing account');
    }
    const started = await startPasskeyReplace(
      store,
      new FakePasskeyCeremony(),
      CONFIG,
      T0,
      account,
    );
    expect(started).toEqual({ ok: false, error: 'No passkey to replace' });
  });

  it('replaces cred-1 with cred-2', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    expect('challengeId' in begin).toBe(true);
    if (!('challengeId' in begin)) {
      return;
    }
    const options = begin.options as {
      excludeCredentials?: Array<{ id: string; type: string }>;
      user: { displayName: string };
    };
    expect(options.excludeCredentials).toEqual([{ id: 'cred-1', type: 'public-key' }]);
    expect(options.user.displayName).toBe('21.gifts');
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish.ok).toBe(true);
    if (!finish.ok) {
      return;
    }
    expect(finish.account.id).toBe(accountId);
    expect(await store.getPasskeyCredential('cred-1')).toBeUndefined();
    expect((await store.getPasskeyCredential('cred-2'))?.accountId).toBe(accountId);
    expect((await store.getAccount(accountId))?.walletRequired).toBe(true);
  });

  it('does not set walletRequired on replace', async () => {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    await store.createAccount({
      id: 'existing',
      linkingKey: null,
      role: 'basis',
      name: 'Ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'b'.repeat(64),
      createdAt: T0,
      rulesAgreedAt: null,
      walletRequired: false,
    });
    expect(
      await store.createPasskeyCredential({
        credentialId: 'cred-1',
        publicKey: new Uint8Array([1]),
        signCount: 0,
        accountId: 'existing',
        createdAt: T0,
      }),
    ).toBe(true);
    const current = await store.getAccount('existing');
    if (current === undefined) {
      throw new Error('missing account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, current);
    expect('challengeId' in begin).toBe(true);
    if (!('challengeId' in begin)) {
      return;
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      current,
    );
    expect(finish.ok).toBe(true);
    expect((await store.getAccount('existing'))?.walletRequired).toBe(false);
    expect((await store.getAccount('existing'))?.walletBackupSeenAt ?? null).toBeNull();
  });

  it('uses the account name as the WebAuthn display name', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    account.name = 'Ada';
    await store.updateAccount(account);
    const named = await store.getAccount(accountId);
    if (named === undefined) {
      throw new Error('missing named account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, named);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const options = begin.options as { user: { displayName: string } };
    expect(options.user.displayName).toBe('Ada');
  });

  it('rejects replace finish with the current credential id', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'ok' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
    expect((await store.getPasskeyCredential('cred-1'))?.accountId).toBe(accountId);
  });

  it('rejects a register challenge on replace finish', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    const register = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      register.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Wrong challenge type' });
  });

  it('rejects another account finishing this replace challenge', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const other = {
      ...account,
      id: 'other',
      viewKey: 'b'.repeat(64),
    };
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      other,
    );
    expect(finish).toEqual({ ok: false, error: 'Unknown or expired challenge' });
  });

  it('rejects replace finish when the challenge has no account id', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    await store.createPasskeyChallenge({
      id: 'ch',
      type: 'replace',
      challenge: 'test-challenge',
      accountId: null,
      consumed: false,
      createdAt: T0,
    });
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      'ch',
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Unknown or expired challenge' });
  });

  it('rejects replace finish with a missing origin', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      undefined,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid origin' });
  });

  it('rejects an invalid attestation on replace finish', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'nope' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
  });

  it('rejects replace when the new id belongs to another account', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    await store.createPasskeyCredential({
      credentialId: 'cred-2',
      publicKey: new Uint8Array([4, 5, 6]),
      signCount: 0,
      accountId: 'other',
      createdAt: T0,
    });
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
  });

  it('rejects replace finish when consume loses the race', async () => {
    const { store: seeded, ceremony, accountId } = await seed();
    class RaceStore extends InMemoryAuthStore {
      override async updatePasskeyChallenge(): Promise<boolean> {
        return false;
      }
    }
    const store = new RaceStore();
    const account = await seeded.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    await store.createAccount(account);
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId,
      createdAt: T0,
    });
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Challenge already used' });
  });

  it('rejects replace finish when replacePasskeyCredential returns false', async () => {
    const { ceremony, accountId } = await seed();
    class FailStore extends InMemoryAuthStore {
      override async replacePasskeyCredential(): Promise<boolean> {
        return false;
      }
    }
    const store = new FailStore();
    const account = {
      id: accountId,
      linkingKey: null,
      role: 'basis' as const,
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: T0,
      rulesAgreedAt: null,
    };
    await store.createAccount(account);
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId,
      createdAt: T0,
    });
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
  });

  it('rejects an expired replace challenge', async () => {
    const { store, ceremony, accountId } = await seed();
    const account = await store.getAccount(accountId);
    if (account === undefined) {
      throw new Error('missing account');
    }
    const begin = await startPasskeyReplace(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeyReplace(
      store,
      ceremony,
      CONFIG,
      T0 + CHALLENGE_TTL_MS + 1,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Challenge expired' });
  });
});

describe('passkey seed', () => {
  async function legacy(): Promise<{
    store: InMemoryAuthStore;
    ceremony: FakePasskeyCeremony;
    account: {
      id: string;
      linkingKey: null;
      role: 'basis';
      name: null;
      forumLawsDismissed: boolean;
      location: null;
      viewKey: string;
      createdAt: number;
      rulesAgreedAt: null;
      walletRequired: boolean;
      walletBackupSeenAt: number;
    };
  }> {
    const store = new InMemoryAuthStore();
    const ceremony = new FakePasskeyCeremony();
    const account = {
      id: 'legacy',
      linkingKey: null,
      role: 'basis' as const,
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: T0,
      rulesAgreedAt: null,
      walletRequired: false,
      walletBackupSeenAt: 9,
    };
    await store.createAccount(account);
    expect(
      await store.createPasskeyCredential({
        credentialId: 'cred-1',
        publicKey: new Uint8Array([1, 2, 3]),
        signCount: 0,
        accountId: account.id,
        createdAt: T0,
      }),
    ).toBe(true);
    return { store, ceremony, account };
  }

  it('refuses start when walletRequired is true', async () => {
    const store = new InMemoryAuthStore();
    await store.createAccount({
      id: 'seeded',
      linkingKey: null,
      role: 'basis',
      name: null,
      forumLawsDismissed: false,
      location: null,
      viewKey: 'a'.repeat(64),
      createdAt: T0,
      rulesAgreedAt: null,
      walletRequired: true,
    });
    const account = await store.getAccount('seeded');
    if (account === undefined) {
      throw new Error('missing account');
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const started = await startPasskeySeed(store, new FakePasskeyCeremony(), CONFIG, T0, account);
      expect(started).toEqual({
        ok: false,
        error: 'This account already has a recovery phrase',
      });
      expect((await store.listPasskeyChallenges()).some((row) => row.type === 'seed')).toBe(false);
      const events = warn.mock.calls
        .map((call) => call[0])
        .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
        .map((arg) => JSON.parse(arg) as Record<string, unknown>);
      expect(
        events.some(
          (e) =>
            e['event'] === 'auth.passkey.seed.fail' &&
            e['accountId'] === 'seeded' &&
            e['error'] === 'This account already has a recovery phrase',
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('issues seed options without excludeCredentials', async () => {
    const { store, ceremony, account } = await legacy();
    const begin = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    expect('challengeId' in begin).toBe(true);
    if (!('challengeId' in begin)) {
      return;
    }
    const options = begin.options as {
      excludeCredentials?: unknown;
      user: { name: string };
    };
    expect(options).not.toHaveProperty('excludeCredentials');
    expect(options.user.name).toBe(account.id);
  });

  it('keeps the account id as the user handle of registration and seed passkeys', async () => {
    const { store, account } = await legacy();
    const ceremony = new SimpleWebAuthnPasskeyCeremony();
    const handle = (id: string): string => Buffer.from(id, 'utf8').toString('base64url');
    const registration = await startPasskeyRegistration(store, ceremony, CONFIG, T0, 'ada');
    const pending = await store.getPasskeyChallenge(registration.challengeId);
    expect((registration.options as { user: { id: string } }).user.id).toBe(
      handle(pending?.accountId ?? ''),
    );
    const seed = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in seed)) {
      throw new Error(`seed refused: ${seed.error}`);
    }
    expect((seed.options as { user: { id: string } }).user.id).toBe(handle(account.id));
  });

  it('rejects seed finish with a missing origin', async () => {
    const { store, ceremony, account } = await legacy();
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      undefined,
      'x',
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid origin' });
  });

  it('rejects an unknown seed challenge', async () => {
    const { store, ceremony, account } = await legacy();
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      'nope',
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Unknown or expired challenge' });
  });

  it('rejects a register challenge on seed finish', async () => {
    const { store, ceremony, account } = await legacy();
    const register = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      register.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Wrong challenge type' });
  });

  it('rejects an invalid attestation on seed finish', async () => {
    const { store, ceremony, account } = await legacy();
    const begin = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'nope' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Invalid passkey' });
  });

  it('rejects seed finish when the credential id is already stored', async () => {
    const { store, ceremony, account } = await legacy();
    await store.createPasskeyCredential({
      credentialId: 'cred-2',
      publicKey: new Uint8Array([4, 5, 6]),
      signCount: 0,
      accountId: 'other',
      createdAt: T0,
    });
    const begin = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({
      ok: false,
      error: 'This account already has a recovery phrase',
    });
    expect((await store.getPasskeyCredential('cred-1'))?.accountId).toBe(account.id);
    expect((await store.getPasskeyCredential('cred-2'))?.accountId).toBe('other');
    expect((await store.getAccount(account.id))?.walletBackupSeenAt).toBe(9);
    expect(
      (await store.listPasskeyCredentials()).filter((row) => row.accountId === account.id),
    ).toHaveLength(1);
  });

  it('rejects seed finish when addSeedPasskeyCredential returns false', async () => {
    const { ceremony, account } = await legacy();
    class FailStore extends InMemoryAuthStore {
      override async addSeedPasskeyCredential(): Promise<boolean> {
        return false;
      }
    }
    const store = new FailStore();
    await store.createAccount(account);
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId: account.id,
      createdAt: T0,
    });
    const begin = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({
      ok: false,
      error: 'This account already has a recovery phrase',
    });
    expect(await store.getPasskeyCredential('cred-2')).toBeUndefined();
  });

  it('rejects seed finish when sessionRefused is true', async () => {
    const { store, ceremony, account } = await legacy();
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      'x',
      { test: 'replace' },
      { ...account, sessionRefused: true },
    );
    expect(finish).toEqual({
      ok: false,
      error: 'This account already has a recovery phrase',
    });
  });

  it('rejects seed finish when walletRequired is true', async () => {
    const { store, ceremony, account } = await legacy();
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      'x',
      { test: 'replace' },
      { ...account, walletRequired: true },
    );
    expect(finish).toEqual({
      ok: false,
      error: 'This account already has a recovery phrase',
    });
  });

  it('rejects another account finishing this seed challenge', async () => {
    const { store, ceremony, account } = await legacy();
    const begin = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      { ...account, id: 'other' },
    );
    expect(finish).toEqual({ ok: false, error: 'Unknown or expired challenge' });
  });

  it('rejects seed finish when consume loses the race', async () => {
    const { ceremony, account } = await legacy();
    class RaceStore extends InMemoryAuthStore {
      override async updatePasskeyChallenge(): Promise<boolean> {
        return false;
      }
    }
    const store = new RaceStore();
    await store.createAccount(account);
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId: account.id,
      createdAt: T0,
    });
    const begin = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({ ok: false, error: 'Challenge already used' });
  });

  it('rejects seed finish when the account is missing after insert', async () => {
    const { ceremony, account } = await legacy();
    class MissingStore extends InMemoryAuthStore {
      override async addSeedPasskeyCredential(): Promise<boolean> {
        return true;
      }
      override async getAccount(): Promise<undefined> {
        return undefined;
      }
    }
    const store = new MissingStore();
    await store.createAccount(account);
    await store.createPasskeyCredential({
      credentialId: 'cred-1',
      publicKey: new Uint8Array([1, 2, 3]),
      signCount: 0,
      accountId: account.id,
      createdAt: T0,
    });
    const begin = await startPasskeySeed(store, ceremony, CONFIG, T0, account);
    if (!('challengeId' in begin)) {
      throw new Error('expected begin');
    }
    const finish = await finishPasskeySeed(
      store,
      ceremony,
      CONFIG,
      T0,
      ORIGIN,
      begin.challengeId,
      { test: 'replace' },
      account,
    );
    expect(finish).toEqual({
      ok: false,
      error: 'This account already has a recovery phrase',
    });
  });
});

describe('passkey recovery begin', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const LOOKUP = { signature: 'ab'.repeat(36), timestamp: 1_700_000_000 };
  const FORWARDED_AT = T0 + 1_000;
  const AFTER_WINDOW = FORWARDED_AT + RECOVERY_SETTLE_AFTER_MS + 1;

  function begin(
    store: InMemoryAuthStore,
    fetchImpl: FetchFn,
    options: { now?: number; admit?: () => Promise<boolean>; sparkPubkey?: string } = {},
  ): ReturnType<typeof startPasskeyRecovery> {
    return startPasskeyRecovery(
      {
        store,
        ceremony: new FakePasskeyCeremony({ challenge: PINNED.challenge }),
        config: CONFIG,
        lnurlServer: LNURL_SERVER,
        fetchImpl,
        now: () => options.now ?? T0,
        ...(options.admit === undefined ? {} : { admit: options.admit }),
      },
      { sparkPubkey: options.sparkPubkey ?? PINNED.oldSparkPubkey, lookup: LOOKUP },
    );
  }

  function warnEvents(warn: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
    return warn.mock.calls
      .map((call) => call[0])
      .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
      .map((arg) => JSON.parse(arg) as Record<string, unknown>);
  }

  it('issues seed-style creation options and stores a recovery challenge', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const { fetchImpl, calls } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    const result = await begin(store, fetchImpl);
    if (!result.ok) {
      throw new Error(`begin refused: ${result.reason}`);
    }
    expect(result.accountId).toBe(PINNED.accountId);
    expect(result.username).toBe(RECOVERY_USERNAME);
    expect(result.challengeId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.options).toEqual({
      challenge: PINNED.challenge,
      rp: { id: 'localhost', name: '21.gifts' },
      user: { id: expect.any(String), name: PINNED.accountId, displayName: RECOVERY_USERNAME },
      pubKeyCredParams: [],
    });
    expect(await store.getPasskeyChallenge(result.challengeId)).toEqual({
      id: result.challengeId,
      type: 'recovery',
      challenge: PINNED.challenge,
      accountId: PINNED.accountId,
      consumed: false,
      createdAt: T0,
    });
    expect(calls.map((call) => [call.route, call.pubkey])).toEqual([
      ['recover', PINNED.oldSparkPubkey],
    ]);
    expect(warnEvents(warn)).toEqual([
      expect.objectContaining({
        event: 'auth.passkey.recovery.begin',
        accountId: PINNED.accountId,
        challengeId: result.challengeId,
      }),
    ]);
    expect(JSON.stringify(warnEvents(warn))).not.toContain(PINNED.oldSparkPubkey);
  });

  it('uses 21.gifts as display name for an account without a name', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const account = await store.getAccount(PINNED.accountId);
    vi.spyOn(store, 'getAccountByVerifiedSparkPubkey').mockResolvedValue({
      ...(account as NonNullable<typeof account>),
      name: null,
    });
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    const result = await begin(store, fetchImpl);
    expect(
      result.ok && (result.options as { user: { displayName: string } }).user.displayName,
    ).toBe('21.gifts');
  });

  it('gives every recovery passkey its own random user handle, never the account id', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    const ceremony = new SimpleWebAuthnPasskeyCeremony();
    const generate = vi.spyOn(ceremony, 'generateRegistrationOptions');
    const users: Array<{ id: string; name: string; displayName: string }> = [];
    for (let i = 0; i < 2; i += 1) {
      const result = await startPasskeyRecovery(
        {
          store,
          ceremony,
          config: CONFIG,
          lnurlServer: LNURL_SERVER,
          fetchImpl,
          now: () => T0,
        },
        { sparkPubkey: PINNED.oldSparkPubkey, lookup: LOOKUP },
      );
      if (!result.ok) {
        throw new Error(`begin refused: ${result.reason}`);
      }
      users.push(
        (result.options as { user: { id: string; name: string; displayName: string } }).user,
      );
    }
    const handles = generate.mock.calls.map(([input]) => input.userID);
    expect(handles.map((handle) => handle.length)).toEqual([32, 32]);
    expect(Buffer.from(handles[0] ?? []).equals(Buffer.from(handles[1] ?? []))).toBe(false);
    const [first, second] = users;
    expect(first?.id).not.toBe(second?.id);
    const accountIdBase64url = Buffer.from(PINNED.accountId, 'utf8').toString('base64url');
    for (const [index, user] of users.entries()) {
      expect(user.id).toBe(Buffer.from(handles[index] ?? []).toString('base64url'));
      expect(user.id).not.toBe(accountIdBase64url);
      expect(user.id).not.toBe(PINNED.accountId);
      expect(Buffer.from(user.id, 'base64url').toString('utf8')).not.toBe(PINNED.accountId);
      expect(user.name).toBe(PINNED.accountId);
      expect(user.displayName).toBe(RECOVERY_USERNAME);
    }
  });

  it('consumes earlier recovery challenges and drops an unforwarded pending recovery', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0 });
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    const first = await begin(store, fetchImpl);
    const second = await begin(store, fetchImpl);
    if (!first.ok || !second.ok) {
      throw new Error('begin refused');
    }
    expect((await store.getPasskeyChallenge(first.challengeId))?.consumed).toBe(true);
    expect((await store.getPasskeyChallenge(second.challengeId))?.consumed).toBe(false);
    expect(await store.getPendingRecovery(PINNED.accountId, T0)).toBeUndefined();
  });

  it('answers not_found for an unknown key without calling the LNURL server', async () => {
    const { fetchImpl, calls } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    expect(await begin(new InMemoryAuthStore(), fetchImpl)).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(calls).toEqual([]);
  });

  it("answers done for a previous wallet's key once its lookup is verified", async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    expect(
      await store.commitRecovery({
        accountId: PINNED.accountId,
        newSparkPubkey: PINNED.newSparkPubkey,
        now: FORWARDED_AT,
      }),
    ).toBe('committed');
    const notFound = scriptedLnurlFetch({ recover: () => lookupUserNotFound() });
    expect(await begin(store, notFound.fetchImpl)).toEqual({ ok: false, reason: 'done' });
    expect(notFound.calls).toHaveLength(1);
    const holds = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    expect(await begin(store, holds.fetchImpl)).toEqual({ ok: false, reason: 'done' });
    const down = scriptedLnurlFetch({ recover: () => new Response('', { status: 502 }) });
    expect(await begin(store, down.fetchImpl)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('refuses a session-refused account and a closed login switch before the lookup', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const { fetchImpl, calls } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    expect(await begin(store, fetchImpl, { admit: async () => false })).toEqual({
      ok: false,
      reason: 'logins_closed',
    });
    expect((await begin(store, fetchImpl, { admit: async () => true })).ok).toBe(true);
    await store.setSessionRefused(PINNED.accountId, true);
    expect(await begin(store, fetchImpl)).toEqual({ ok: false, reason: 'wrong_account' });
    expect(calls).toHaveLength(1);
  });

  it('answers unavailable while the lookup is not verified', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    for (const answer of [
      () => new Response('"invalid signature"', { status: 400 }),
      () => new Response('', { status: 404 }),
      () => new Response('"internal server error"', { status: 500 }),
    ]) {
      const { fetchImpl } = scriptedLnurlFetch({ recover: answer });
      expect(await begin(store, fetchImpl)).toEqual({ ok: false, reason: 'unavailable' });
    }
    expect(await store.listPasskeyChallenges()).toEqual([]);
  });

  it('answers operator when the old key no longer holds the username', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    for (const answer of [() => lookupUserNotFound(), () => lookupHolds('bob')]) {
      const { fetchImpl } = scriptedLnurlFetch({ recover: answer });
      expect(await begin(store, fetchImpl)).toEqual({ ok: false, reason: 'operator' });
    }
    expect(warnEvents(warn)).toEqual([
      expect.objectContaining({
        event: 'auth.passkey.recovery.fail',
        stage: 'begin',
        accountId: PINNED.accountId,
        error: 'operator',
      }),
      expect.objectContaining({ event: 'auth.passkey.recovery.fail', error: 'operator' }),
    ]);
    expect(await store.listPasskeyChallenges()).toEqual([]);
  });

  it('answers operator for an account without a username', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const account = await store.getAccount(PINNED.accountId);
    vi.spyOn(store, 'getAccountByVerifiedSparkPubkey').mockResolvedValue({
      ...(account as NonNullable<typeof account>),
      username: null,
    });
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    expect(await begin(store, fetchImpl)).toEqual({ ok: false, reason: 'operator' });
  });

  it('answers done when a commit lands while the lookup runs', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    const { fetchImpl } = scriptedLnurlFetch({
      recover: async () => {
        expect(
          await store.commitRecovery({
            accountId: PINNED.accountId,
            newSparkPubkey: PINNED.newSparkPubkey,
            now: FORWARDED_AT,
          }),
        ).toBe('committed');
        return lookupUserNotFound();
      },
    });
    expect(await begin(store, fetchImpl, { now: AFTER_WINDOW })).toEqual({
      ok: false,
      reason: 'done',
    });
    expect((await store.getAccount(PINNED.accountId))?.sparkPubkey).toBe(PINNED.newSparkPubkey);
    expect(warnEvents(warn).some((e) => e['error'] === 'operator')).toBe(false);
  });

  it('answers operator when the account left the key during the lookup without a commit', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const byKey = vi.spyOn(store, 'getAccountByVerifiedSparkPubkey');
    const { fetchImpl } = scriptedLnurlFetch({
      recover: () => {
        byKey.mockResolvedValue(undefined);
        return lookupUserNotFound();
      },
    });
    expect(await begin(store, fetchImpl)).toEqual({ ok: false, reason: 'operator' });
    expect(byKey).toHaveBeenCalledTimes(2);
  });

  it('keeps a forwarded pending recovery inside the settling window', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupUserNotFound() });
    expect(await begin(store, fetchImpl, { now: FORWARDED_AT + RECOVERY_SETTLE_AFTER_MS })).toEqual(
      { ok: false, reason: 'unavailable' },
    );
    expect((await store.getAccount(PINNED.accountId))?.sparkPubkey).toBe(PINNED.oldSparkPubkey);
  });

  it('commits a forwarded pending recovery after the window when the old key lost the name', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupUserNotFound() });
    expect(await begin(store, fetchImpl, { now: AFTER_WINDOW })).toEqual({
      ok: false,
      reason: 'done',
    });
    expect((await store.getAccount(PINNED.accountId))?.sparkPubkey).toBe(PINNED.newSparkPubkey);
    expect(warnEvents(warn)).toContainEqual(
      expect.objectContaining({
        event: 'account.recovery.committed',
        accountId: PINNED.accountId,
        via: 'begin',
      }),
    );
  });

  it('answers unavailable when the settling commit does not land', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    vi.spyOn(store, 'commitRecovery').mockResolvedValue('changed');
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupUserNotFound() });
    expect(await begin(store, fetchImpl, { now: AFTER_WINDOW })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('drops a forwarded pending recovery after the window when the old key still holds the name, then starts', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    const result = await begin(store, fetchImpl, { now: AFTER_WINDOW });
    expect(result.ok).toBe(true);
    expect(await store.getPendingRecovery(PINNED.accountId, AFTER_WINDOW)).toBeUndefined();
    expect((await store.getPasskeyChallenge(STAGED_CHALLENGE_ID))?.consumed).toBe(true);
    expect(warnEvents(warn)).toContainEqual(
      expect.objectContaining({
        event: 'account.recovery.dropped',
        accountId: PINNED.accountId,
        via: 'begin',
      }),
    );
  });

  it('answers unavailable after the window for an unverified lookup of a forwarded recovery', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => new Response('', { status: 503 }) });
    expect(await begin(store, fetchImpl, { now: AFTER_WINDOW })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect((await store.getPendingRecovery(PINNED.accountId, AFTER_WINDOW))?.forwardedAt).toBe(
      FORWARDED_AT,
    );
  });

  it('answers unavailable when the drop did not land and the forwarded recovery remains', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: FORWARDED_AT });
    vi.spyOn(store, 'dropPendingRecovery').mockResolvedValue(false);
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    expect(await begin(store, fetchImpl, { now: AFTER_WINDOW })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(warnEvents(warn).some((e) => e['event'] === 'account.recovery.dropped')).toBe(false);
  });

  it('answers unavailable when the store does not start the challenge', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    for (const outcome of ['forwarded', 'changed'] as const) {
      vi.spyOn(store, 'startRecoveryChallenge').mockResolvedValueOnce(outcome);
      expect(await begin(store, fetchImpl)).toEqual({ ok: false, reason: 'unavailable' });
    }
  });

  it('propagates a store failure', async () => {
    const store = new InMemoryAuthStore();
    vi.spyOn(store, 'getAccountByVerifiedSparkPubkey').mockRejectedValue(new Error('db'));
    const { fetchImpl } = scriptedLnurlFetch({});
    await expect(begin(store, fetchImpl)).rejects.toThrow('db');
  });
});

describe('passkey recovery finish', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const ceremony = new FakePasskeyCeremony({ challenge: PINNED.challenge });

  async function started(): Promise<{ store: InMemoryAuthStore; challengeId: string }> {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    const { fetchImpl } = scriptedLnurlFetch({ recover: () => lookupHolds('ada') });
    const result = await startPasskeyRecovery(
      { store, ceremony, config: CONFIG, lnurlServer: LNURL_SERVER, fetchImpl, now: () => T0 },
      { sparkPubkey: PINNED.oldSparkPubkey, lookup: { signature: 'ab'.repeat(36), timestamp: 1 } },
    );
    if (!result.ok) {
      throw new Error(`begin refused: ${result.reason}`);
    }
    return { store, challengeId: result.challengeId };
  }

  function finish(
    store: InMemoryAuthStore,
    challengeId: string,
    overrides: {
      origin?: string | undefined;
      credential?: unknown;
      newSparkPubkey?: string;
      signature?: { pubkey: string; signature: string };
      now?: number;
      admit?: () => Promise<boolean>;
    } = {},
  ): ReturnType<typeof finishPasskeyRecovery> {
    return finishPasskeyRecovery(
      {
        store,
        ceremony,
        config: CONFIG,
        now: () => overrides.now ?? T0,
        ...(overrides.admit === undefined ? {} : { admit: overrides.admit }),
      },
      {
        origin: 'origin' in overrides ? overrides.origin : ORIGIN,
        challengeId,
        credential: overrides.credential ?? { test: 'recovery', id: PINNED.credentialId },
        newSparkPubkey: overrides.newSparkPubkey ?? PINNED.newSparkPubkey,
        signature: overrides.signature ?? {
          pubkey: PINNED.oldSparkPubkey,
          signature: PINNED.signature,
        },
      },
    );
  }

  it('stores the pending recovery with the pinned SDK signature and consumes the challenge', async () => {
    const { store, challengeId } = await started();
    expect(RECOVERY_CREDENTIAL_ID).toBe(PINNED.credentialId);
    expect(await finish(store, challengeId)).toEqual({ ok: true, accountId: PINNED.accountId });
    expect(await store.getPendingRecovery(PINNED.accountId, T0)).toEqual({
      accountId: PINNED.accountId,
      oldSparkPubkey: PINNED.oldSparkPubkey,
      newSparkPubkey: PINNED.newSparkPubkey,
      credentialId: PINNED.credentialId,
      publicKey: Uint8Array.of(4, 5, 6),
      signCount: 0,
      createdAt: T0,
      forwardedAt: null,
    });
    expect((await store.getPasskeyChallenge(challengeId))?.consumed).toBe(true);
    expect(await store.getPasskeyCredential(PINNED.credentialId)).toBeUndefined();
    expect((await store.getAccount(PINNED.accountId))?.sparkPubkey).toBe(PINNED.oldSparkPubkey);
    const events = warn.mock.calls.map(
      (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'auth.passkey.recovery.finish',
        accountId: PINNED.accountId,
      }),
    );
    expect(JSON.stringify(events)).not.toContain(PINNED.signature);
  });

  it('answers a repeat of the stored finish again without a write', async () => {
    const { store, challengeId } = await started();
    expect((await finish(store, challengeId)).ok).toBe(true);
    const storedBefore = await store.getPendingRecovery(PINNED.accountId, T0);
    expect(await finish(store, challengeId, { now: T0 + 5_000 })).toEqual({
      ok: true,
      accountId: PINNED.accountId,
    });
    expect(await store.getPendingRecovery(PINNED.accountId, T0 + 5_000)).toEqual(storedBefore);
  });

  it('refuses a used challenge with another credential', async () => {
    const { store, challengeId } = await started();
    expect((await finish(store, challengeId)).ok).toBe(true);
    // A valid old-key signature for the fake attestation `{ test: 'ok' }` (credential cred-1).
    const otherCredential = signCompact(
      recoveryMessage({
        accountId: PINNED.accountId,
        challenge: PINNED.challenge,
        credentialId: 'cred-1',
        newSparkPubkey: PINNED.newSparkPubkey,
      }),
      PINNED_PRIVATE_KEYS.old,
    );
    expect(
      await finish(store, challengeId, {
        credential: { test: 'ok' },
        signature: { pubkey: PINNED.oldSparkPubkey, signature: otherCredential },
      }),
    ).toEqual({ ok: false, error: 'Challenge already used', accountId: PINNED.accountId });
    expect((await store.getPendingRecovery(PINNED.accountId, T0))?.credentialId).toBe(
      PINNED.credentialId,
    );
  });

  it('uses the credential id verifyRegistration returns, never the browser id', async () => {
    const { store, challengeId } = await started();
    expect(
      await finish(store, challengeId, { credential: { test: 'ok', id: PINNED.credentialId } }),
    ).toEqual({ ok: false, error: 'Invalid recovery signature', accountId: PINNED.accountId });
    expect((await store.getPasskeyChallenge(challengeId))?.consumed).toBe(false);
    expect(
      await finish(store, challengeId, { credential: { test: 'recovery', id: 'browser-id' } }),
    ).toEqual({ ok: true, accountId: PINNED.accountId });
  });

  it('refuses a missing or foreign origin', async () => {
    const { store, challengeId } = await started();
    expect(await finish(store, challengeId, { origin: undefined })).toEqual({
      ok: false,
      error: 'Invalid origin',
    });
    expect(await finish(store, challengeId, { origin: 'https://evil.test' })).toEqual({
      ok: false,
      error: 'Invalid origin',
    });
  });

  it('refuses unknown, expired, and foreign-type challenges', async () => {
    const { store, challengeId } = await started();
    expect(await finish(store, 'f'.repeat(64))).toEqual({
      ok: false,
      error: 'Unknown or expired challenge',
    });
    expect(await finish(store, challengeId, { now: T0 + CHALLENGE_TTL_MS + 1 })).toEqual({
      ok: false,
      error: 'Challenge expired',
    });
    const register = await startPasskeyRegistration(store, ceremony, CONFIG, T0);
    expect(await finish(store, register.challengeId)).toEqual({
      ok: false,
      error: 'Wrong challenge type',
    });
  });

  it('refuses a recovery challenge without an account or for a missing account', async () => {
    const store = new InMemoryAuthStore();
    for (const [id, accountId] of [
      ['1'.repeat(64), null],
      ['2'.repeat(64), 'missing-account'],
    ] as const) {
      await store.createPasskeyChallenge({
        id,
        type: 'recovery',
        challenge: PINNED.challenge,
        accountId,
        consumed: false,
        createdAt: T0,
      });
      expect(await finish(store, id)).toEqual({ ok: false, error: 'Unknown or expired challenge' });
    }
  });

  it('refuses a session-refused account and a closed login switch', async () => {
    const { store, challengeId } = await started();
    expect(await finish(store, challengeId, { admit: async () => false })).toEqual({
      ok: false,
      error: LOGINS_CLOSED_ERROR,
      accountId: PINNED.accountId,
    });
    await store.setSessionRefused(PINNED.accountId, true);
    expect(await finish(store, challengeId)).toEqual({
      ok: false,
      error: WRONG_ACCOUNT_ERROR,
      accountId: PINNED.accountId,
    });
    expect(await store.getPendingRecovery(PINNED.accountId, T0)).toBeUndefined();
  });

  it('refuses a signer that is not the verified wallet key', async () => {
    const { store, challengeId } = await started();
    expect(
      await finish(store, challengeId, {
        signature: { pubkey: PINNED.newSparkPubkey, signature: PINNED.signature },
      }),
    ).toEqual({ ok: false, error: 'Invalid recovery signature', accountId: PINNED.accountId });
    expect(
      await finish(store, challengeId, {
        signature: { pubkey: PINNED.oldSparkPubkey, signature: PINNED.signatureHighS },
      }),
    ).toEqual({ ok: false, error: 'Invalid recovery signature', accountId: PINNED.accountId });
  });

  it('refuses an account whose wallet key is missing or not verified', async () => {
    const store = new InMemoryAuthStore();
    await store.createAccount({
      id: PINNED.accountId,
      linkingKey: null,
      role: 'verified',
      name: 'ada',
      username: 'ada',
      forumLawsDismissed: false,
      location: null,
      viewKey: 'd'.repeat(64),
      createdAt: 1,
      rulesAgreedAt: 1,
      walletRequired: true,
    });
    const challenge = {
      id: '3'.repeat(64),
      type: 'recovery' as const,
      challenge: PINNED.challenge,
      accountId: PINNED.accountId,
      consumed: false,
      createdAt: T0,
    };
    await store.createPasskeyChallenge(challenge);
    const refused = {
      ok: false,
      error: 'Invalid recovery signature',
      accountId: PINNED.accountId,
    };
    expect(await finish(store, challenge.id)).toEqual(refused);
    await store.claimSparkPubkey(PINNED.accountId, PINNED.oldSparkPubkey);
    expect(await finish(store, challenge.id)).toEqual(refused);
  });

  it('refuses the old key as the new wallet key', async () => {
    const { store, challengeId } = await started();
    expect(await finish(store, challengeId, { newSparkPubkey: PINNED.oldSparkPubkey })).toEqual({
      ok: false,
      error: 'Wallet key is already in use',
      accountId: PINNED.accountId,
    });
  });

  it('refuses an attestation that does not verify', async () => {
    const { store, challengeId } = await started();
    expect(await finish(store, challengeId, { credential: { test: 'nope' } })).toEqual({
      ok: false,
      error: 'Invalid passkey',
      accountId: PINNED.accountId,
    });
  });

  it('maps a new key held by another account to Wallet key is already in use', async () => {
    const { store, challengeId } = await started();
    await seedRecoverableAccount(store, {
      id: '00000000-0000-4000-8000-0000000000b2',
      username: 'bob',
      sparkPubkey: PINNED.newSparkPubkey,
    });
    expect(await finish(store, challengeId)).toEqual({
      ok: false,
      error: 'Wallet key is already in use',
      accountId: PINNED.accountId,
    });
    expect((await store.getPasskeyChallenge(challengeId))?.consumed).toBe(false);
  });

  it('maps a credential id held by a stored passkey to Invalid passkey', async () => {
    const { store, challengeId } = await started();
    await store.createPasskeyCredential({
      credentialId: PINNED.credentialId,
      publicKey: Uint8Array.of(9),
      signCount: 0,
      accountId: '00000000-0000-4000-8000-0000000000b3',
      createdAt: T0,
    });
    expect(await finish(store, challengeId)).toEqual({
      ok: false,
      error: 'Invalid passkey',
      accountId: PINNED.accountId,
    });
  });

  it('maps the remaining store refusals', async () => {
    const { store, challengeId } = await started();
    const spy = vi.spyOn(store, 'storePendingRecovery');
    spy.mockResolvedValueOnce('changed');
    expect(await finish(store, challengeId)).toEqual({
      ok: false,
      error: 'Invalid recovery signature',
      accountId: PINNED.accountId,
    });
    spy.mockResolvedValueOnce('pending');
    expect(await finish(store, challengeId)).toEqual({
      ok: false,
      error: 'A recovery is already pending',
      accountId: PINNED.accountId,
    });
  });

  it('propagates a store failure', async () => {
    const { store, challengeId } = await started();
    vi.spyOn(store, 'storePendingRecovery').mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: '23505' }),
    );
    await expect(finish(store, challengeId)).rejects.toThrow('duplicate key');
  });
});

describe('passkey authentication of a pending recovery passkey', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('answers Recovery is not finished, and Unknown credential once it expired', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0 });
    const ceremony = new FakePasskeyCeremony();
    const first = await startPasskeyAuthentication(store, ceremony, CONFIG, T0);
    expect(
      await finishPasskeyAuthentication(store, ceremony, CONFIG, T0, ORIGIN, first.challengeId, {
        test: 'ok',
        id: PINNED.credentialId,
      }),
    ).toEqual({ ok: false, error: RECOVERY_PENDING_ERROR });
    const later = T0 + CHALLENGE_TTL_MS + 1;
    const second = await startPasskeyAuthentication(store, ceremony, CONFIG, later);
    expect(
      await finishPasskeyAuthentication(
        store,
        ceremony,
        CONFIG,
        later,
        ORIGIN,
        second.challengeId,
        {
          test: 'ok',
          id: PINNED.credentialId,
        },
      ),
    ).toEqual({ ok: false, error: 'Unknown credential' });
  });

  it('signs in when the commit lands between the credential and the pending reads', async () => {
    const store = new InMemoryAuthStore();
    await seedPinnedAccount(store);
    await stagePendingRecovery(store, { createdAt: T0, forwardedAt: T0 + 1_000 });
    const at = T0 + 2_000;
    const readPending = store.getPendingRecoveryByCredentialId.bind(store);
    vi.spyOn(store, 'getPendingRecoveryByCredentialId').mockImplementationOnce(
      async (credentialId, now) => {
        expect(
          await store.commitRecovery({
            accountId: PINNED.accountId,
            newSparkPubkey: PINNED.newSparkPubkey,
            now,
          }),
        ).toBe('committed');
        return readPending(credentialId, now);
      },
    );
    const ceremony = new FakePasskeyCeremony();
    const started = await startPasskeyAuthentication(store, ceremony, CONFIG, at);
    const result = await finishPasskeyAuthentication(
      store,
      ceremony,
      CONFIG,
      at,
      ORIGIN,
      started.challengeId,
      { test: 'ok', id: PINNED.credentialId },
    );
    expect(result.ok && result.value.account.id).toBe(PINNED.accountId);
    expect((await store.getPasskeyCredential(PINNED.credentialId))?.signCount).toBe(1);
  });
});
