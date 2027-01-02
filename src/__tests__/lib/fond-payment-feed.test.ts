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
const QUOTE = { asOf: '2026-10-07T12:00:00.000Z', source: 'test', rates: { USD: '62345.12' } };
const PRICE_EVENT = `event: price\ndata: ${JSON.stringify(QUOTE)}\n\n`;

/** A store that has no price yet. */
const noPrice = async (): Promise<null> => null;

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
  fond: Account | null | Error = account(),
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
          return fond ?? undefined;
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
    feed.publishPrice(QUOTE);
    expect(first.mock.calls).toEqual([[null]]);
    expect(second.mock.calls).toEqual([[null], [null], [QUOTE]]);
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
    ['a row of the Fond', 'fond-account', 1],
    ['a row of a member', 'ada', 0],
  ])('publishes only what changes the list: %s', async (_name, accountId, times) => {
    const { deps, heard } = setup();
    await publishWalletReport(deps, accountId);
    expect(heard).toHaveBeenCalledTimes(times);
    expect(events).toEqual([]);
  });

  it.each([
    ['is missing', null],
    ['cannot sign payouts', account({ role: 'basis' })],
  ])('publishes nothing when the Fond account %s', async (_name, fond) => {
    const { deps, heard } = setup(fond);
    await publishWalletReport(deps, 'fond-account');
    expect(heard).not.toHaveBeenCalled();
  });

  it('publishes the stored row when the account lookup fails, logs it, and does not throw', async () => {
    const { deps, heard } = setup(new Error('down'));
    await publishWalletReport(deps, 'fond-account');
    expect(heard).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['fond.payments.event_failed']);
  });
});

describe('publishWalletRead', () => {
  it('publishes a read of the Fond wallet and looks for no missed event outside a pass', async () => {
    const { deps, heard, listObservedPayments } = setup(account(), [observed('t1')]);
    await publishWalletRead(deps, 'fond-account', 't1', false);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(listObservedPayments).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('logs every payment that only the periodic pass found, looked up by its own id', async () => {
    const { deps, heard, listObservedPayments } = setup(account(), [observed('t1')]);
    await publishWalletRead(deps, 'fond-account', 't1', true);
    await publishWalletRead(deps, 'fond-account', 't2', true);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['fond.payments.event_missed', 'fond.payments.event_missed']);
    expect(listObservedPayments.mock.calls).toEqual([
      ['fond-account', WALLET, 1, { paymentId: 't1' }],
      ['fond-account', WALLET, 1, { paymentId: 't2' }],
    ]);
  });

  it('logs nothing when a report had brought the payment', async () => {
    const { deps } = setup();
    await publishWalletRead(deps, 'fond-account', 't1', true);
    expect(events).toEqual([]);
  });

  it('asks for no missed event without a verified wallet', async () => {
    const { deps, heard, listObservedPayments } = setup(account({ sparkPubkeyVerifiedAt: null }));
    await publishWalletRead(deps, 'fond-account', 't1', true);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(listObservedPayments).not.toHaveBeenCalled();
  });

  it.each([
    ['another account', 'ada', account()],
    ['no Fond account', 'fond-account', null],
  ])('publishes nothing for %s', async (_name, accountId, fond) => {
    const { deps, heard } = setup(fond);
    await publishWalletRead(deps, accountId, 't1', true);
    expect(heard).not.toHaveBeenCalled();
  });

  it('publishes the stored transfer when the account lookup fails, logs it, and does not throw', async () => {
    const { deps, heard } = setup(new Error('down'));
    await publishWalletRead(deps, 'fond-account', 't1', true);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['fond.payments.event_failed']);
  });

  it('publishes once when only the search for a missed event fails', async () => {
    const { deps, heard, listObservedPayments } = setup();
    listObservedPayments.mockRejectedValueOnce(new Error('down'));
    await publishWalletRead(deps, 'fond-account', 't1', true);
    expect(heard).toHaveBeenCalledTimes(1);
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
      noPrice,
    ).getReader();
    feed.publish();
    expect(await chunks(reader, 2)).toEqual(['retry: 1000\n\n', 'event: payments\ndata: {}\n\n']);
    finish(true);
    expect(await chunks(reader, 1)).toEqual(['event: compared\ndata: {"ok":true}\n\n']);
    await reader.cancel();
  });

  it('starts with the stored price and sends each new one', async () => {
    const feed = new FondPaymentFeed();
    const reader = fondPaymentEventStream(
      feed,
      () => new Promise(() => undefined),
      async () => QUOTE,
    ).getReader();
    expect(await chunks(reader, 2)).toEqual(['retry: 1000\n\n', PRICE_EVENT]);
    feed.publishPrice({ ...QUOTE, rates: { USD: '63000' } });
    expect(await chunks(reader, 1)).toEqual([PRICE_EVENT.replace('62345.12', '63000')]);
    await reader.cancel();
  });

  it.each([
    ['older than', '2026-10-07T11:59:00.000Z', 0],
    ['the same as', QUOTE.asOf, 0],
    ['newer than', '2026-10-07T12:01:00.000Z', 1],
  ])(
    'sends a stored price %s the one a change brought only when it is newer',
    async (_name, asOf, times) => {
      const feed = new FondPaymentFeed();
      let found: (quote: typeof QUOTE) => void = () => undefined;
      const reader = fondPaymentEventStream(
        feed,
        () => new Promise(() => undefined),
        () => new Promise((resolve) => (found = resolve)),
      ).getReader();
      feed.publishPrice(QUOTE);
      found({ ...QUOTE, asOf });
      await Promise.resolve();
      await Promise.resolve();
      feed.publish();
      const sent = await chunks(reader, 3 + times);
      expect(sent.slice(0, 2)).toEqual(['retry: 1000\n\n', PRICE_EVENT]);
      expect(sent.slice(2, -1)).toEqual(Array(times).fill(PRICE_EVENT.replace(QUOTE.asOf, asOf)));
      expect(sent.at(-1)).toBe('event: payments\ndata: {}\n\n');
      await reader.cancel();
    },
  );

  it('logs a stored price it cannot read and goes on', async () => {
    const reader = fondPaymentEventStream(
      new FondPaymentFeed(),
      async () => true,
      () => Promise.reject(new Error('down')),
    ).getReader();
    expect(await chunks(reader, 2)).toEqual([
      'retry: 1000\n\n',
      'event: compared\ndata: {"ok":true}\n\n',
    ]);
    expect(events).toEqual(['fx.spot.read_failed']);
    await reader.cancel();
  });

  it('says that a comparison failed when it throws', async () => {
    const reader = fondPaymentEventStream(
      new FondPaymentFeed(),
      () => Promise.reject(new Error('down')),
      noPrice,
    ).getReader();
    expect((await chunks(reader, 2))[1]).toBe('event: compared\ndata: {"ok":false}\n\n');
    await reader.cancel();
  });

  it('keeps an idle connection open and stops when it is cancelled', async () => {
    vi.useFakeTimers();
    const feed = new FondPaymentFeed();
    const reader = fondPaymentEventStream(
      feed,
      () => new Promise(() => undefined),
      noPrice,
    ).getReader();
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
    const stream = fondPaymentEventStream(feed, () => compared, noPrice);
    await stream.cancel();
    finish(true);
    await compared;
    await Promise.resolve();
    expect(feed.size).toBe(0);
  });

  it('closes a connection that no longer reads', async () => {
    const feed = new FondPaymentFeed();
    const reader = fondPaymentEventStream(
      feed,
      () => new Promise(() => undefined),
      noPrice,
    ).getReader();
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
