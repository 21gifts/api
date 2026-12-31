import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '@/lib/auth/store';
import {
  FOND_EVENTS_KEEPALIVE_MS,
  FondPaymentFeed,
  comparableWallet,
  fondPaymentEventStream,
  publishWalletRead,
  publishWalletReport,
} from '@/lib/fond-payment-feed';
import { setDiagnosticSink } from '@/lib/log';
import type { ObservedPayment } from '@/lib/wallet-transfer-store';

const FOND = 'tondo-fond';
const WALLET = `02${'a'.repeat(64)}`;

let events: string[];

beforeEach(() => {
  events = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  setDiagnosticSink((event) => {
    events.push(event);
  });
});

afterEach(() => {
  setDiagnosticSink(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function account(partial: Partial<Account> = {}): Account {
  return {
    id: 'fond-account',
    linkingKey: null,
    role: 'fond',
    name: 'Fond',
    username: FOND,
    location: null,
    forumLawsDismissed: false,
    viewKey: 'b'.repeat(64),
    createdAt: 1,
    rulesAgreedAt: null,
    sparkPubkey: WALLET,
    sparkPubkeyVerifiedAt: 1,
    ...partial,
  };
}

function observed(id: string): ObservedPayment {
  return { id, direction: 'in', amountSats: 21, paidAt: new Date(0), sparkInvoice: null };
}

/** Feed with one listener, the Fond account, and the payments nobody reported. */
function setup(
  fond: Account | undefined | Error = account(),
  unreported: ObservedPayment[] = [],
): {
  deps: Parameters<typeof publishWalletRead>[0];
  heard: ReturnType<typeof vi.fn>;
  listObservedPayments: ReturnType<typeof vi.fn>;
} {
  const feed = new FondPaymentFeed();
  const heard = vi.fn();
  feed.subscribe(heard);
  const listObservedPayments = vi.fn(async () => unreported);
  return {
    deps: {
      feed,
      authStore: {
        getAccountByUsername: async () => {
          if (fond instanceof Error) {
            throw fond;
          }
          return fond;
        },
      },
      fondUsername: FOND,
      observedPayments: { listObservedPayments },
    },
    heard,
    listObservedPayments,
  };
}

describe('FondPaymentFeed', () => {
  it('tells every subscriber until it unsubscribes', () => {
    const feed = new FondPaymentFeed();
    const first = vi.fn();
    const second = vi.fn();
    const endFirst = feed.subscribe(first);
    feed.subscribe(second);
    expect(feed.size).toBe(2);
    feed.publish();
    endFirst();
    feed.publish();
    expect(feed.size).toBe(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });
});

describe('comparableWallet', () => {
  it('is the current key only when it is verified', () => {
    expect(comparableWallet(account())).toBe(WALLET);
    expect(comparableWallet(account({ sparkPubkeyVerifiedAt: null }))).toBeNull();
    expect(comparableWallet({ sparkPubkeyVerifiedAt: 1 })).toBeNull();
  });
});

describe('publishWalletReport', () => {
  it.each([
    ['the Fond reports', 'fond-account', [{ counterpartyAccountId: null }], 1],
    [
      'a member reports a payment with the Fond',
      'ada',
      [{ counterpartyAccountId: 'fond-account' }],
      1,
    ],
    ['a member reports another payment', 'ada', [{ counterpartyAccountId: 'bob' }], 0],
    ['a report has no payment', 'fond-account', [], 0],
  ])('publishes only what changes the list: %s', async (_name, reporter, payments, times) => {
    const { deps, heard } = setup();
    await publishWalletReport(deps, reporter, payments);
    expect(heard).toHaveBeenCalledTimes(times);
    expect(events).toEqual([]);
  });

  it.each([
    ['is missing', undefined],
    ['cannot sign payouts', account({ role: 'basis' })],
  ])('publishes nothing when the Fond account %s', async (_name, fond) => {
    const { deps, heard } = setup(fond);
    await publishWalletReport(deps, 'fond-account', [{ counterpartyAccountId: null }]);
    expect(heard).not.toHaveBeenCalled();
  });

  it('logs a failed account lookup and does not throw', async () => {
    const { deps, heard } = setup(new Error('down'));
    await publishWalletReport(deps, 'fond-account', [{ counterpartyAccountId: null }]);
    expect(heard).not.toHaveBeenCalled();
    expect(events).toEqual(['fond.payments.event_failed']);
  });
});

describe('publishWalletRead', () => {
  it('publishes a read of the Fond wallet and looks for no missed event outside a pass', async () => {
    const { deps, heard, listObservedPayments } = setup(account(), [observed('t1')]);
    await publishWalletRead(deps, 'fond-account', ['t1'], false);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(listObservedPayments).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('logs an event that only the periodic pass found', async () => {
    const { deps, heard } = setup(account(), [observed('t1')]);
    await publishWalletRead(deps, 'fond-account', ['t1'], true);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['fond.payments.event_missed']);
  });

  it('logs nothing when the pass changed only payments a report brought', async () => {
    const { deps } = setup(account(), [observed('old')]);
    await publishWalletRead(deps, 'fond-account', ['t1'], true);
    expect(events).toEqual([]);
  });

  it('asks for no missed event without a verified wallet', async () => {
    const { deps, heard, listObservedPayments } = setup(account({ sparkPubkeyVerifiedAt: null }));
    await publishWalletRead(deps, 'fond-account', ['t1'], true);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(listObservedPayments).not.toHaveBeenCalled();
  });

  it.each([
    ['another account', 'ada', account()],
    ['no Fond account', 'fond-account', undefined],
  ])('publishes nothing for %s', async (_name, accountId, fond) => {
    const { deps, heard } = setup(fond);
    await publishWalletRead(deps, accountId, ['t1'], true);
    expect(heard).not.toHaveBeenCalled();
  });

  it('logs a failed lookup and does not throw', async () => {
    const { deps } = setup(new Error('down'));
    await publishWalletRead(deps, 'fond-account', ['t1'], true);
    expect(events).toEqual(['fond.payments.event_failed']);
  });
});

describe('fondPaymentEventStream', () => {
  async function chunks(
    reader: { read: () => Promise<{ value?: Uint8Array | undefined }> },
    count: number,
  ): Promise<string[]> {
    const found: string[] = [];
    for (let i = 0; i < count; i += 1) {
      found.push(new TextDecoder().decode((await reader.read()).value));
    }
    return found;
  }

  it('sends the retry time, every change, and the end of the comparison', async () => {
    const feed = new FondPaymentFeed();
    let finish: (ok: boolean) => void = () => undefined;
    const reader = fondPaymentEventStream(
      feed,
      () => new Promise<boolean>((resolve) => (finish = resolve)),
    ).getReader();
    feed.publish();
    expect(await chunks(reader, 2)).toEqual(['retry: 1000\n\n', 'event: payments\ndata: {}\n\n']);
    finish(true);
    expect(await chunks(reader, 1)).toEqual(['event: compared\ndata: {"ok":true}\n\n']);
    await reader.cancel();
  });

  it('says that a comparison failed when it throws', async () => {
    const reader = fondPaymentEventStream(new FondPaymentFeed(), () =>
      Promise.reject(new Error('down')),
    ).getReader();
    expect((await chunks(reader, 2))[1]).toBe('event: compared\ndata: {"ok":false}\n\n');
    await reader.cancel();
  });

  it('keeps an idle connection open and stops when it is cancelled', async () => {
    vi.useFakeTimers();
    const feed = new FondPaymentFeed();
    const reader = fondPaymentEventStream(feed, () => new Promise(() => undefined)).getReader();
    await vi.advanceTimersByTimeAsync(FOND_EVENTS_KEEPALIVE_MS);
    expect((await chunks(reader, 2))[1]).toBe(':\n\n');
    await reader.cancel();
    expect(feed.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends nothing after the connection ended', async () => {
    const feed = new FondPaymentFeed();
    let finish: (ok: boolean) => void = () => undefined;
    const compared = new Promise<boolean>((resolve) => (finish = resolve));
    const stream = fondPaymentEventStream(feed, () => compared);
    await stream.cancel();
    finish(true);
    await compared;
    await Promise.resolve();
    expect(feed.size).toBe(0);
  });

  it('closes a connection that no longer reads', async () => {
    const feed = new FondPaymentFeed();
    const reader = fondPaymentEventStream(feed, () => new Promise(() => undefined)).getReader();
    for (let i = 0; i < 200; i += 1) {
      feed.publish();
    }
    expect(feed.size).toBe(0);
    let read = 0;
    while (!(await reader.read()).done) {
      read += 1;
    }
    expect(read).toBe(102);
  });
});
