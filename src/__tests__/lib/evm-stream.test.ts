import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { FakeSocketFactory, type FakeSocket } from '@/__tests__/helpers/fake-relay-socket';
import { loggedEvents } from '@/__tests__/helpers/shop-proof-fixture';
import { EvmStream } from '@/lib/evm-stream';

const URL_WITH_KEY = 'wss://node.test/secret-key';
const LOGS = ['logs', { address: '0xtoken' }];

let warn: MockInstance;

beforeEach(() => {
  vi.useFakeTimers();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A stream over fake sockets, with what its owner was told. */
function setUp() {
  const factory = new FakeSocketFactory();
  const onSubscribed = vi.fn();
  const onEvent = vi.fn();
  const stream = new EvmStream({
    chainId: 137,
    url: URL_WITH_KEY,
    createSocket: factory.create,
    now: () => Date.now(),
    onSubscribed,
    onEvent,
  });
  return { factory, stream, onSubscribed, onEvent };
}

/** What was sent on a socket. */
function requests(socket: FakeSocket): { id: number; method: string; params: unknown[] }[] {
  return socket.sent.map((raw) => JSON.parse(raw) as never);
}

/** Deliver one message of the node. */
function say(socket: FakeSocket, message: unknown): void {
  socket.emit('message', { data: JSON.stringify(message) });
}

/** Deliver one event of a subscription. */
function event(socket: FakeSocket, subscription: string, result: unknown): void {
  say(socket, { jsonrpc: '2.0', method: 'eth_subscription', params: { subscription, result } });
}

/** Reasons of the logged breaks. */
function reasons(): unknown[] {
  return loggedEvents(warn).map((row) => row['reason']);
}

describe('EvmStream', () => {
  it('opens one socket for the first subscription and hands on the events of each', () => {
    const { factory, stream, onSubscribed, onEvent } = setUp();
    expect(factory.sockets).toHaveLength(0);
    stream.subscribe('a', LOGS);
    stream.subscribe('a', ['other']);
    expect(factory.last().url).toBe(URL_WITH_KEY);
    factory.last().emit('open');
    stream.subscribe('b', ['newHeads']);
    expect(factory.sockets).toHaveLength(1);
    expect(requests(factory.last())).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: LOGS },
      { jsonrpc: '2.0', id: 2, method: 'eth_subscribe', params: ['newHeads'] },
    ]);
    say(factory.last(), { id: 1, result: '0xs1' });
    say(factory.last(), { id: 2, result: '0xs2' });
    expect(onSubscribed.mock.calls).toEqual([['a'], ['b']]);
    event(factory.last(), '0xs2', { number: '0x1' });
    event(factory.last(), '0xs1', { logIndex: '0x3' });
    // Not an event or answer of this stream.
    event(factory.last(), '0xs9', {});
    say(factory.last(), { id: 99, result: '0xs9' });
    say(factory.last(), null);
    factory.last().emit('message', { data: 'not json' });
    expect(onEvent.mock.calls).toEqual([
      ['b', { number: '0x1' }],
      ['a', { logIndex: '0x3' }],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('ends one subscription at the node and the socket with the last one', () => {
    const { factory, stream, onEvent } = setUp();
    stream.subscribe('a', LOGS);
    stream.subscribe('b', ['newHeads']);
    const socket = factory.last();
    socket.emit('open');
    say(socket, { id: 1, result: '0xs1' });
    say(socket, { id: 2, result: '0xs2' });
    stream.unsubscribe('nobody');
    stream.unsubscribe('a');
    expect(requests(socket).at(-1)).toMatchObject({ method: 'eth_unsubscribe', params: ['0xs1'] });
    event(socket, '0xs1', {});
    expect(onEvent).not.toHaveBeenCalled();
    stream.unsubscribe('b');
    expect(socket.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    // Late words of a closed socket change nothing.
    socket.emit('open');
    event(socket, '0xs2', {});
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('ends a subscription that was given up before the node confirmed it', () => {
    const { factory, stream, onSubscribed } = setUp();
    stream.subscribe('a', LOGS);
    stream.subscribe('b', ['newHeads']);
    const socket = factory.last();
    socket.emit('open');
    stream.unsubscribe('a');
    say(socket, { id: 1, result: '0xs1' });
    expect(onSubscribed).not.toHaveBeenCalled();
    expect(requests(socket).at(-1)).toMatchObject({ method: 'eth_unsubscribe', params: ['0xs1'] });

    // Given up and asked for again: only one of the two confirmed ones stays.
    stream.subscribe('a', LOGS);
    stream.unsubscribe('a');
    stream.subscribe('a', LOGS);
    const [first, second] = requests(socket)
      .filter(({ method }) => method === 'eth_subscribe')
      .slice(-2);
    say(socket, { id: first!.id, result: '0xs3' });
    say(socket, { id: second!.id, result: '0xs4' });
    expect(onSubscribed.mock.calls).toEqual([['a']]);
    expect(requests(socket).at(-1)).toMatchObject({ method: 'eth_unsubscribe', params: ['0xs4'] });
  });

  it('opens again after a break, with growing pauses, and subscribes everything again', async () => {
    const { factory, stream, onSubscribed } = setUp();
    stream.subscribe('a', LOGS);
    factory.last().emit('open');
    say(factory.last(), { id: 1, result: '0xs1' });
    factory.last().emit('close');
    // While it waits, a new subscription starts no second connection.
    stream.subscribe('b', ['newHeads']);
    await vi.advanceTimersByTimeAsync(999);
    expect(factory.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(factory.sockets).toHaveLength(2);
    factory.last().emit('open');
    expect(requests(factory.last())).toHaveLength(2);
    say(factory.last(), { id: 1, result: '0xs1' });
    expect(onSubscribed).toHaveBeenCalledTimes(2);
    // It breaks again at once: the next pause is twice as long.
    factory.last().emit('error');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(factory.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(factory.sockets).toHaveLength(3);
    // A connection that held starts small again.
    factory.last().emit('open');
    await vi.advanceTimersByTimeAsync(20_000);
    say(factory.last(), {});
    await vi.advanceTimersByTimeAsync(10_000);
    factory.last().emit('close');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(factory.sockets).toHaveLength(4);
    expect(reasons()).toEqual(['closed', 'error', 'closed']);
    expect(loggedEvents(warn)[0]).toMatchObject({ event: 'shop.evm.stream_failed', chainId: 137 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-key');
  });

  it('pauses a minute at most', async () => {
    const { factory, stream } = setUp();
    stream.subscribe('a', LOGS);
    for (const [n, seconds] of [1, 2, 4, 8, 16, 32, 60, 60].entries()) {
      factory.last().emit('close');
      await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1);
      expect(factory.sockets).toHaveLength(n + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(factory.sockets).toHaveLength(n + 2);
    }
  });

  it('gives up a socket that does not open, cannot be made, or refuses', async () => {
    const { factory, stream } = setUp();
    stream.subscribe('a', LOGS);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(factory.last().closed).toBe(true);
    factory.throwNext = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(factory.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    factory.last().emit('open');
    say(factory.last(), { id: 1, error: { code: -32601, message: 'no subscriptions' } });
    expect(factory.last().closed).toBe(true);
    await vi.advanceTimersByTimeAsync(4_000);
    factory.last().throwOnSend = true;
    factory.last().throwOnClose = true;
    factory.last().emit('open');
    expect(reasons()).toEqual(['open', 'open', 'refused', 'error']);
    stream.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks a quiet node for a sign of life and leaves one that gives none', async () => {
    const { factory, stream } = setUp();
    stream.subscribe('a', LOGS);
    const socket = factory.last();
    socket.emit('open');
    await vi.advanceTimersByTimeAsync(15_000);
    const check = requests(socket).at(-1)!;
    expect(check).toMatchObject({ method: 'eth_chainId', params: [] });
    say(socket, { id: check.id, result: '0x89' });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.closed).toBe(true);
    expect(reasons()).toEqual(['silent']);
  });
});
