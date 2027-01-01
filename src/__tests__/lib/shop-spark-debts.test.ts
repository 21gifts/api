import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { SqlClient } from '@/lib/auth/sql';
import { concatBytes, decodeProto, protoBytesField, protoVarintField } from '@/lib/protobuf';
import {
  claimedSparkDebts,
  coordinatorSparkDebts,
  type ShopSparkDebtAnswer,
  type ShopSparkDebtQuery,
} from '@/lib/shop-spark-debts';

const NOW = Date.parse('2026-10-14T12:00:00.000Z');
const TRANSFER = '01900000-0000-7000-8000-00000000abcd';
const OTHER = '01900000-0000-7000-8000-00000000ef01';
const WALLET = `02${'a'.repeat(64)}`;
const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';

/** A transfer over the price of a payment. */
function query(sparkInvoice: string | null = null): ShopSparkDebtQuery {
  return {
    accountId: ACCOUNT,
    walletPubkey: WALLET,
    amountSats: 2100,
    transfer: {
      id: TRANSFER,
      incoming: true,
      sparkInvoice,
      amountSats: 2100,
      createdAt: new Date(NOW),
      state: 'final',
      expiresAt: null,
    },
  };
}

interface Reply {
  status: number;
  transferId?: string;
}

/** One gRPC-web frame. */
function frame(flags: number, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(5);
  header[0] = flags;
  new DataView(header.buffer).setUint32(1, payload.byteLength);
  return concatBytes(header, payload);
}

/** One invoice of an answer. */
function entry(invoice: string, { status, transferId }: Reply): Uint8Array {
  const bytes = Uint8Array.from(Buffer.from((transferId ?? '').replaceAll('-', ''), 'hex'));
  return protoBytesField(
    2,
    concatBytes(
      protoBytesField(1, invoice),
      protoVarintField(2, status),
      ...(transferId === undefined ? [] : [protoBytesField(3, protoBytesField(1, bytes))]),
    ),
  );
}

/** The check over stored invoices and a coordinator that answers from `replies`. */
function setup(
  stored: Record<string, Reply | 'missing' | 'down'>,
  deadlineMs = NOW + 5_000,
): {
  run: (sparkInvoice?: string | null) => Promise<ShopSparkDebtAnswer>;
  batches: string[][];
  params: unknown[][];
} {
  const batches: string[][] = [];
  const params: unknown[][] = [];
  const sql: SqlClient = {
    query: async <T>(text: string, values: readonly unknown[] = []): Promise<T[]> => {
      params.push([...values]);
      return (
        text.includes('AS own')
          ? [{ own: Object.hasOwn(stored, String(values[0])) }]
          : Object.keys(stored).map((invoice) => ({ invoice }))
      ) as T[];
    },
    execute: () => Promise.reject(new Error('no write expected')),
  };
  const check = coordinatorSparkDebts({
    sql,
    operatorUrl: 'https://op.example',
    now: () => NOW,
    fetchImpl: async (_url, init) => {
      const invoices = decodeProto((init?.body as Uint8Array).subarray(5))
        .filter((field) => field.field === 3)
        .map((field) => new TextDecoder().decode(field.value as Uint8Array));
      batches.push(invoices);
      if (invoices.some((invoice) => stored[invoice] === 'down')) {
        return new Response('', { status: 502 });
      }
      const entries = invoices.flatMap((invoice) => {
        const reply = stored[invoice];
        return typeof reply === 'object' ? [entry(invoice, reply)] : [];
      });
      return new Response(
        concatBytes(
          frame(0, concatBytes(...entries)),
          frame(0x80, new TextEncoder().encode('grpc-status: 0')),
        ),
      );
    },
  });
  return {
    run: (sparkInvoice = null) => check(query(sparkInvoice), deadlineMs),
    batches,
    params,
  };
}

let warn: MockInstance;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
});

describe('claimedSparkDebts', () => {
  it('takes a transfer with an invoice for the debt of that invoice', async () => {
    expect(await claimedSparkDebts(query(), NOW)).toBe('none');
    expect(await claimedSparkDebts(query('spark1x'), NOW)).toBe('debt');
  });
});

describe('coordinatorSparkDebts', () => {
  it('tells an invoice of the api from a foreign one without asking the coordinator', async () => {
    const { run, batches, params } = setup({ spark1own: { status: 2 } });
    expect(await run(' SPARK1OWN ')).toBe('debt');
    expect(await run('spark1foreign')).toBe('foreign');
    expect(batches).toEqual([]);
    expect(params[0]).toEqual(['spark1own', ACCOUNT]);
  });

  it('asks nobody without an invoice the transfer could have paid', async () => {
    const { run, batches, params } = setup({});
    expect(await run()).toBe('none');
    expect(batches).toEqual([]);
    expect(params[0]).toEqual([
      WALLET,
      2100,
      ACCOUNT,
      '2026-07-15T12:00:00.000Z',
      '2026-10-14T11:00:00.000Z',
      '2026-10-12',
      TRANSFER.replaceAll('-', ''),
    ]);
  });

  it.each<[string, Record<string, Reply | 'missing' | 'down'>, ShopSparkDebtAnswer]>([
    ['paid by the transfer', { a: { status: 2, transferId: TRANSFER } }, 'debt'],
    ['being paid by the transfer', { a: { status: 1, transferId: TRANSFER } }, 'debt'],
    ['paid by a transfer without a name', { a: { status: 2 } }, 'debt'],
    ['paid by another transfer', { a: { status: 2, transferId: OTHER } }, 'none'],
    [
      'not paid, returned, or mismatched',
      { a: { status: 0 }, b: { status: 4 }, c: { status: 5 } },
      'none',
    ],
    ['being paid by a transfer without a name', { a: { status: 1 } }, 'undecided'],
    ['in a state this version does not know', { a: { status: 9 } }, 'undecided'],
    ['left out of the answer', { a: { status: 0 }, b: 'missing' }, 'undecided'],
    ['behind a failing coordinator', { a: 'down' }, 'undecided'],
    ['one undecided, one paid', { a: 'missing', b: { status: 2, transferId: TRANSFER } }, 'debt'],
  ])('answers for an invoice %s', async (_name, stored, answer) => {
    expect(await setup(stored).run()).toBe(answer);
  });

  it('logs a failed batch and trusts the other one', async () => {
    const stored: Record<string, Reply | 'down'> = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`i${i}`, { status: 0 }]),
    );
    stored['i100'] = 'down';
    const { run, batches } = setup(stored);
    expect(await run()).toBe('undecided');
    expect(batches.map((batch) => batch.length)).toEqual([100, 1]);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'shop.spark.debt_query_failed',
      reason: 'http',
    });
    stored['i0'] = { status: 2, transferId: TRANSFER };
    expect(await run()).toBe('debt');
  });

  it('stays undecided when no time is left to ask', async () => {
    const { run, batches } = setup({ a: { status: 0 } }, NOW);
    expect(await run()).toBe('undecided');
    expect(batches).toEqual([]);
  });
});
