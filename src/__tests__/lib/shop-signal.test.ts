import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShopSignal } from '@/lib/shop-signal';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ShopSignal', () => {
  it('wakes a running wait when its key is raised, and only then', async () => {
    const signal = new ShopSignal();
    const a = signal.subscribe('a');
    const b = signal.subscribe('b');
    const waited = a.wait(1_000);
    const other = b.wait(1_000);
    signal.raise(['a', 'nobody']);
    expect(await waited).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await other).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers a key raised between the subscription and the wait at once, once', async () => {
    const signal = new ShopSignal();
    const sub = signal.subscribe('a');
    signal.raise(['a']);
    expect(await sub.wait(0)).toBe(true);
    expect(await sub.wait(0)).toBe(false);
    expect(await sub.wait(-1)).toBe(false);
  });

  it('wakes every subscriber of a key', async () => {
    const signal = new ShopSignal();
    const waits = [signal.subscribe('a').wait(1_000), signal.subscribe('a').wait(1_000)];
    signal.raise(new Set(['a']));
    expect(await Promise.all(waits)).toEqual([true, true]);
  });

  it('wakes the subscribers a database notification names', async () => {
    const signal = new ShopSignal();
    const waits = ['a', 'b', 'c'].map((key) => signal.subscribe(key).wait(1_000));
    for (const payload of ShopSignal.payloads(new Set(['a', 'c']))) {
      signal.receive(payload);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.all(waits)).toEqual([true, false, true]);
  });

  it('wakes everybody after a break of the listening connection', async () => {
    const signal = new ShopSignal();
    const waits = ['a', 'b'].map((key) => signal.subscribe(key).wait(1_000));
    signal.raiseAll();
    expect(await Promise.all(waits)).toEqual([true, true]);
  });

  it('tells a listener of every change, and that changes may be missing after a break', () => {
    const signal = new ShopSignal();
    const listener = vi.fn();
    const end = signal.listen(listener);
    signal.raise(new Set(['a', 'b']));
    signal.raise([]);
    signal.receive('c d');
    signal.raiseAll();
    expect(listener.mock.calls).toEqual([[['a', 'b']], [['c', 'd']], [null]]);
    end();
    signal.raise(['a']);
    signal.raiseAll();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(signal.size).toBe(0);
  });

  it('ends a running wait on close and forgets the key with its last subscriber', async () => {
    const signal = new ShopSignal();
    const first = signal.subscribe('a');
    const second = signal.subscribe('a');
    expect(signal.size).toBe(1);
    const waited = first.wait(1_000);
    first.close();
    expect(await waited).toBe(false);
    expect(signal.size).toBe(1);
    second.close();
    expect(signal.size).toBe(0);

    const later = signal.subscribe('a');
    second.close();
    expect(signal.size).toBe(1);
    const woken = later.wait(1_000);
    signal.raise(['a']);
    expect(await woken).toBe(true);
  });
});

describe('ShopSignal.payloads', () => {
  it('has no payload without a change', () => {
    expect(ShopSignal.payloads(new Set())).toEqual([]);
  });

  it('splits many ids into payloads Postgres accepts', () => {
    const ids = Array.from({ length: 201 }, () => crypto.randomUUID());
    const payloads = ShopSignal.payloads(ids);
    expect(payloads).toHaveLength(3);
    expect(payloads.every((payload) => payload.length < 8000)).toBe(true);
    expect(payloads.flatMap((payload) => payload.split(' '))).toEqual(ids);
  });
});
