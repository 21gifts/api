import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '@/lib/auth/store';
import { getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { FreePaymentsConfig } from '@/lib/config';
import { concatBytes, decodeProto, protoBytesField, protoVarintField } from '@/lib/protobuf';
import { RecordingPublisher } from '@/lib/nostr/publish';
import type { NostrEventFrame } from '@/lib/nostr/query';
import { zapReceiptSecretKey } from '@/lib/nostr/zap-receipt';
import { notifyPaymentReceived, type PaymentReceived } from '@/lib/payment-received';
import { InMemoryPushStore } from '@/lib/push-store';
import { encodeSparkAddress } from '@/lib/spark-address';
import { encodeSparkInvoice, uuidV7 } from '@/lib/spark-invoice';
import {
  InMemorySparkInvoiceStore,
  MEMBER_SPARK_CLAIM_LEASE_MS,
  MEMBER_SPARK_INVOICE_CAP,
  MEMBER_SPARK_PUSH_RETRY_MS,
  type MemberSparkInvoiceIssue,
  type SparkInvoiceIssue,
  type SparkInvoiceStore,
} from '@/lib/spark-invoice-store';
import { InMemorySparkTransferClaims } from '@/lib/spark-transfer-claim';
import {
  MEMBER_SPARK_INVOICE_PRUNE_INTERVAL_MS,
  SPARK_INVOICE_WINDOW_MS,
  SPARK_RECEIPT_MAX_DELAY_MS,
  SPARK_RECEIPT_MAX_REFUSALS,
  SPARK_RECOVERY_INTERVAL_MS,
  SPARK_RECOVERY_MAX_AGE_MS,
  SPARK_RECOVERY_PAGE,
  SPARK_RECOVERY_PAUSE_MS,
  SPARK_WORKER_INTERVAL_MS,
  runSparkInvoiceTick,
  startMemberSparkInvoicePrune,
  startSparkInvoiceWorker,
  type SparkWorkerDeps,
  type SparkWorkerState,
} from '@/lib/spark-worker';

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const OWNER = '0209cb7d2b5d3df3a0ac4ef86cfcfa229ffa52b687d797274c8669cbd5235eccd5';
const config: FreePaymentsConfig = {
  zapNsec: new Uint8Array(32).fill(0x11),
  operatorUrl: 'https://op.example',
};
const zapRequest = (relays: string[] = ['wss://relay.one', 'wss://relay.two']): string =>
  JSON.stringify({
    id: 'dd'.repeat(32),
    pubkey: 'aa'.repeat(32),
    created_at: 1,
    kind: 9734,
    tags: [
      ['p', 'bb'.repeat(32)],
      ['e', 'cc'.repeat(32)],
      ...(relays.length > 0 ? [['relays', ...relays]] : []),
    ],
    content: '',
    sig: 'ee'.repeat(64),
  });

function row(n: number, partial: Partial<SparkInvoiceIssue> = {}): SparkInvoiceIssue {
  return {
    paymentHash: n.toString(16).padStart(64, '0'),
    invoice: `spark1inv${n}`,
    receiverPubkey: OWNER,
    amountSats: 21,
    bolt11: `lnbc21n1pr${n}`,
    zapRequest: zapRequest(),
    createdAt: new Date(NOW - 1000),
    ...partial,
  };
}

type Reply = { status?: number; transferId?: Uint8Array };

function frame(flags: number, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(5);
  header[0] = flags;
  new DataView(header.buffer).setUint32(1, payload.byteLength);
  return concatBytes(header, payload);
}

function requestedInvoices(body: unknown): string[] {
  const bytes = body as Uint8Array;
  return decodeProto(bytes.subarray(5))
    .filter((f) => f.field === 3)
    .map((f) => new TextDecoder().decode(f.value as Uint8Array));
}

/** Fake coordinator: answers each requested invoice from `replies` (missing → omitted). */
function operator(
  replies: Map<string, Reply>,
  extra: (invoices: string[]) => Uint8Array[] = () => [],
): ReturnType<typeof vi.fn> & { batches: string[][] } {
  const batches: string[][] = [];
  const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const invoices = requestedInvoices(init?.body);
    batches.push(invoices);
    const entries = invoices.flatMap((invoice) => {
      const reply = replies.get(invoice);
      if (reply === undefined) {
        return [];
      }
      return [
        protoBytesField(
          2,
          concatBytes(
            protoBytesField(1, invoice),
            ...(reply.status === undefined ? [] : [protoVarintField(2, reply.status)]),
            ...(reply.transferId === undefined
              ? []
              : [protoBytesField(3, protoBytesField(1, reply.transferId))]),
          ),
        ),
      ];
    });
    return new Response(
      concatBytes(
        frame(0, concatBytes(...entries, ...extra(invoices))),
        frame(0x80, new TextEncoder().encode('grpc-status: 0')),
      ),
      { status: 200 },
    );
  });
  return Object.assign(fn, { batches });
}

function deps(
  store: SparkInvoiceStore,
  fetchImpl: SparkWorkerDeps['fetchImpl'],
  overrides: Partial<SparkWorkerDeps> = {},
): SparkWorkerDeps & {
  ingested: NostrEventFrame[];
  publisher: RecordingPublisher;
  claimed: Map<string, string>;
} {
  const ingested: NostrEventFrame[] = [];
  const publisher = new RecordingPublisher();
  // Like the receipt ingest: the first receipt for a payment hash claims it.
  const claimed = new Map<string, string>();
  return {
    store,
    config,
    fetchImpl,
    publisher,
    ingest: async (event) => {
      ingested.push(event);
      const bolt11 = event.tags.find((tag) => tag[0] === 'bolt11')?.[1] ?? '';
      const hash = Number.parseInt(bolt11.replace('lnbc21n1pr', ''), 10)
        .toString(16)
        .padStart(64, '0');
      if (!claimed.has(hash)) {
        claimed.set(hash, event.id);
      }
      return claimed.get(hash) === event.id;
    },
    claims: { zapPaymentReceiptId: async (hash) => claimed.get(hash) },
    transferClaims: new InMemorySparkTransferClaims(),
    notifyPayment: async () => 'queued',
    now: () => NOW,
    ingested,
    claimed,
    ...overrides,
  } as SparkWorkerDeps & {
    ingested: NostrEventFrame[];
    publisher: RecordingPublisher;
    claimed: Map<string, string>;
  };
}

function events(warn: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((call) => call[0])
    .filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('{'))
    .map((arg) => JSON.parse(arg) as Record<string, unknown>);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('runSparkInvoiceTick', () => {
  it('turns a finalized invoice into exactly one ingested and published receipt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const replies = new Map<string, Reply>([['spark1inv1', { status: 1 }]]);
    const fetchImpl = operator(replies);
    const d = deps(store, fetchImpl);

    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(0);

    replies.set('spark1inv1', { status: 2, transferId: Uint8Array.of(0xab, 0xcd) });
    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(1);
    const receipt = d.ingested[0] as NostrEventFrame;
    expect(receipt.kind).toBe(9735);
    expect(receipt.pubkey).toBe(getPublicKey(zapReceiptSecretKey(config.zapNsec, OWNER)));
    expect(verifyEvent(receipt as Parameters<typeof verifyEvent>[0])).toBe(true);
    expect(receipt.tags).toContainEqual(['bolt11', 'lnbc21n1pr1']);
    expect(receipt.tags).toContainEqual(['description', zapRequest()]);
    expect(receipt.tags).toContainEqual(['P', 'aa'.repeat(32)]);
    expect(receipt.tags.some((t) => t[0] === 'preimage')).toBe(false);
    expect(d.publisher.calls).toHaveLength(1);
    expect(d.publisher.calls[0]?.urls).toEqual(['wss://relay.one', 'wss://relay.two']);
    expect(d.publisher.calls[0]?.event['id']).toBe(receipt.id);
    expect(await store.listOpen(new Date(0))).toEqual([]);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'spark.invoice.settled', paymentHash: row(1).paymentHash }),
    );

    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(1);
    expect(fetchImpl.mock.calls).toHaveLength(2);
  });

  it('records the transfer id and receipt id when settling', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const settle = vi.spyOn(store, 'markSettled');
    const d = deps(
      store,
      operator(new Map([['spark1inv1', { status: 2, transferId: Uint8Array.of(1, 2) }]])),
    );
    await runSparkInvoiceTick(d);
    expect(settle).toHaveBeenCalledWith(row(1).paymentHash, '0102', d.ingested[0]?.id);
  });

  it('settles a finalized invoice without a transfer id with a null transfer id', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const settle = vi.spyOn(store, 'markSettled');
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    await runSparkInvoiceTick(d);
    expect(settle).toHaveBeenCalledWith(row(1).paymentHash, null, d.ingested[0]?.id);
  });

  it('credits nothing for a transfer that paid a shop payment, records it once, and tries it no more', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    await store.issueMember({
      invoice: 'spark1pay1',
      kind: 'pay',
      accountId: '00000000-0000-4000-8000-00000000000a',
      receiverPubkey: OWNER,
      amountSats: 21,
      createdAt: new Date(NOW - 1000),
      expiresAt: new Date(NOW + SPARK_INVOICE_WINDOW_MS),
    });
    const transferClaims = new InMemorySparkTransferClaims();
    const paid = new Uint8Array(16).fill(1);
    const pushed = new Uint8Array(16).fill(2);
    for (const [debtRef, id] of [
      ['purchase-1', '01'.repeat(16)],
      ['purchase-2', '02'.repeat(16)],
    ] as const) {
      await transferClaims.claim({
        debt: 'shop_payment',
        debtRef,
        transferId: id,
        receiverPubkey: OWNER,
        amountSats: 21,
        sinceMs: NOW,
        nowMs: NOW,
      });
    }
    const fetchImpl = operator(
      new Map([
        ['spark1inv1', { status: 2, transferId: paid }],
        ['spark1pay1', { status: 2, transferId: pushed }],
      ]),
    );
    const notifyPayment = vi.fn(async () => 'queued' as const);
    const d = deps(store, fetchImpl, { transferClaims, notifyPayment });
    const state: SparkWorkerState = {
      refusals: new Map(),
      recovery: { pass: 0, after: null, dueAt: 0 },
    };
    await runSparkInvoiceTick(d, state);
    await runSparkInvoiceTick(d, state);
    expect(d.ingested).toEqual([]);
    expect(notifyPayment).not.toHaveBeenCalled();
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
    // The bill is not asked about again; the member invoice is until it expires.
    expect(fetchImpl.batches).toEqual([['spark1inv1'], ['spark1pay1'], ['spark1pay1']]);
    const memberKey = createHash('sha256').update('spark1pay1').digest('hex');
    expect(
      events(warn)
        .filter((event) => event['event'] === 'spark.alert.transfer_claimed')
        .map(({ debt, debtRef, claimedBy, claimedByRef }) => [
          debt,
          debtRef,
          claimedBy,
          claimedByRef,
        ]),
    ).toEqual([
      ['zap', row(1).paymentHash, 'shop_payment', 'purchase-1'],
      ['member_invoice', memberKey, 'shop_payment', 'purchase-2'],
    ]);
    expect(transferClaims.refusals).toHaveLength(2);
  });

  it('claims the transfer before the ingest, and a repeated ingest owns it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const transferClaims = new InMemorySparkTransferClaims();
    const purchase = {
      debt: 'shop_payment',
      debtRef: 'purchase-1',
      transferId: '01'.repeat(16),
      receiverPubkey: OWNER,
      amountSats: 21,
      sinceMs: NOW,
      nowMs: NOW,
    } as const;
    const reply = { status: 2, transferId: new Uint8Array(16).fill(1) };
    const seen: unknown[] = [];
    const d = deps(store, operator(new Map([['spark1inv1', reply]])), { transferClaims });
    const { ingest } = d;
    let fails = true;
    d.ingest = async (event, receipt) => {
      seen.push(await transferClaims.claim(purchase));
      if (fails) {
        throw new Error('db down');
      }
      return ingest(event, receipt);
    };
    await expect(runSparkInvoiceTick(d)).rejects.toThrow('db down');
    fails = false;
    await runSparkInvoiceTick(d);
    const taken = { kind: 'taken', debt: 'zap', debtRef: row(1).paymentHash };
    expect(seen).toEqual([taken, taken]);
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  describe('a payment the coordinator names no transfer for, and a purchase over the same sats', () => {
    const DAY = 24 * 60 * 60_000;
    const PURCHASE_ID = '01'.repeat(16);
    const issued = (atMs: number): string =>
      encodeSparkInvoice({
        identityPublicKey: OWNER,
        id: uuidV7(atMs, new Uint8Array(10)),
        amountSats: 21,
      });

    /** Tick over one finalized, unnamed bill after a purchase claimed at `purchaseMs`. */
    async function tickAfterPurchase(
      invoice: string,
      purchaseMs: number,
      sentIds?: Map<string, string>,
    ): Promise<{
      d: ReturnType<typeof deps>;
      store: InMemorySparkInvoiceStore;
      transferClaims: InMemorySparkTransferClaims;
      state: SparkWorkerState;
    }> {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const store = new InMemorySparkInvoiceStore(new Map(), sentIds);
      await store.issue(row(1, { invoice }));
      const transferClaims = new InMemorySparkTransferClaims();
      await transferClaims.claim({
        debt: 'shop_payment',
        debtRef: 'purchase-1',
        transferId: PURCHASE_ID,
        receiverPubkey: OWNER,
        amountSats: 21,
        sinceMs: purchaseMs,
        nowMs: purchaseMs,
      });
      const d = deps(store, operator(new Map([[invoice, { status: 2 }]])), { transferClaims });
      const state: SparkWorkerState = {
        refusals: new Map(),
        recovery: { pass: 0, after: null, dueAt: 0 },
      };
      await runSparkInvoiceTick(d, state);
      return { d, store, transferClaims, state };
    }

    it('credits a bill that was issued after the purchase claimed its transfer', async () => {
      const { d, transferClaims } = await tickAfterPurchase(issued(NOW - 1000), NOW - 1001);
      expect(d.ingested).toHaveLength(1);
      expect(transferClaims.refusals).toEqual([]);
    });

    it('counts from the first issue, not from the last hand-out', async () => {
      // The row was handed out again a second ago; the purchase lies between both.
      const { d, transferClaims } = await tickAfterPurchase(issued(NOW - 2 * DAY), NOW - DAY);
      expect(d.ingested).toEqual([]);
      expect(transferClaims.refusals).toHaveLength(1);
    });

    it.each([
      ['no Spark invoice', 'spark1inv1'],
      ['an address without invoice fields', encodeSparkAddress(OWNER)],
    ])('counts the whole recovery age for %s', async (_name, invoice) => {
      const inside = await tickAfterPurchase(invoice, NOW - SPARK_RECOVERY_MAX_AGE_MS);
      expect(inside.d.ingested).toEqual([]);
      const outside = await tickAfterPurchase(invoice, NOW - SPARK_RECOVERY_MAX_AGE_MS - 1);
      expect(outside.d.ingested).toHaveLength(1);
    });

    it("credits by the payer's stored transfer, and refuses the purchase's own one", async () => {
      const invoice = issued(NOW - 1000);
      const other = '02020202-0202-0202-0202-020202020202';
      const credited = await tickAfterPurchase(invoice, NOW, new Map([[invoice, other]]));
      expect(credited.d.ingested).toHaveLength(1);
      expect(await credited.store.listByPaymentHashes([row(1).paymentHash])).toMatchObject([
        { status: 'settled', transferId: '02'.repeat(16) },
      ]);

      const refused = await tickAfterPurchase(invoice, NOW, new Map([[invoice, PURCHASE_ID]]));
      expect(refused.d.ingested).toEqual([]);
      expect(refused.state.refusals.get(row(1).paymentHash)?.retryAt).toBe(
        Number.POSITIVE_INFINITY,
      );
    });

    it("tries again, and credits once the payer's transfer is stored", async () => {
      const invoice = issued(NOW - 1000);
      const { d, store, transferClaims, state } = await tickAfterPurchase(invoice, NOW);
      expect(d.ingested).toEqual([]);
      expect(state.refusals.get(row(1).paymentHash)).toMatchObject({
        count: 1,
        retryAt: NOW + SPARK_WORKER_INTERVAL_MS,
      });
      vi.spyOn(store, 'sentTransferId').mockResolvedValue('03'.repeat(16));
      d.now = () => NOW + SPARK_WORKER_INTERVAL_MS;
      await runSparkInvoiceTick(d, state);
      expect(d.ingested).toHaveLength(1);
      expect(transferClaims.refusals).toHaveLength(1);
    });
  });

  it('does nothing for not found, pending, returned, mismatched, and unknown statuses', async () => {
    const store = new InMemorySparkInvoiceStore();
    for (let n = 1; n <= 7; n += 1) {
      await store.issue(row(n));
    }
    const d = deps(
      store,
      operator(
        new Map<string, Reply>([
          ['spark1inv1', {}],
          ['spark1inv2', { status: 1 }],
          ['spark1inv3', { status: 4 }],
          ['spark1inv4', { status: 5 }],
          ['spark1inv5', { status: 6 }],
          ['spark1inv6', { status: 7 }],
          ['spark1inv7', { status: 9 }],
        ]),
      ),
    );
    await runSparkInvoiceTick(d);
    expect(d.ingested).toEqual([]);
    expect(d.publisher.calls).toEqual([]);
    expect(await store.listOpen(new Date(0))).toHaveLength(7);
  });

  it('queries in batches of 100', async () => {
    const store = new InMemorySparkInvoiceStore();
    for (let n = 1; n <= 250; n += 1) {
      await store.issue(row(n, { createdAt: new Date(NOW - 100_000 + n) }));
    }
    const fetchImpl = operator(new Map());
    await runSparkInvoiceTick(deps(store, fetchImpl));
    expect(fetchImpl.batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(fetchImpl.batches[0]?.[0]).toBe('spark1inv1');
    expect(fetchImpl.batches[2]?.[49]).toBe('spark1inv250');
  });

  it('polls only invoices issued in the last 60 minutes', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1, { createdAt: new Date(NOW - SPARK_INVOICE_WINDOW_MS) }));
    await store.issue(row(2, { createdAt: new Date(NOW - SPARK_INVOICE_WINDOW_MS - 1) }));
    const fetchImpl = operator(new Map());
    await runSparkInvoiceTick(deps(store, fetchImpl));
    expect(fetchImpl.batches).toEqual([['spark1inv1']]);
  });

  it('does not call the coordinator when nothing is open', async () => {
    const fetchImpl = operator(new Map());
    await runSparkInvoiceTick(deps(new InMemorySparkInvoiceStore(), fetchImpl));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('logs a failed batch and continues with the next one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    for (let n = 1; n <= 201; n += 1) {
      await store.issue(row(n, { createdAt: new Date(NOW - 100_000 + n) }));
    }
    const good = operator(new Map([['spark1inv201', { status: 2 }]]));
    let call = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      call += 1;
      if (call === 1) {
        return new Response(null, { status: 200, headers: { 'grpc-status': '14' } });
      }
      if (call === 2) {
        return new Response('', { status: 502 });
      }
      return good(url, init);
    });
    const d = deps(store, fetchImpl);
    await runSparkInvoiceTick(d);
    const failed = events(warn).filter((e) => e['event'] === 'spark.query.failed');
    expect(failed).toEqual([
      expect.objectContaining({ reason: 'grpc', grpcStatus: 14 }),
      expect.objectContaining({ reason: 'http' }),
    ]);
    expect(failed[1]).not.toHaveProperty('grpcStatus');
    expect(d.ingested).toHaveLength(1);
  });

  it('ignores invoices that are not in the batch and settles a repeated entry once', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const fetchImpl = operator(new Map([['spark1inv1', { status: 2 }]]), () => [
      protoBytesField(2, concatBytes(protoBytesField(1, 'spark1inv1'), protoVarintField(2, 2))),
      protoBytesField(2, concatBytes(protoBytesField(1, 'spark1stranger'), protoVarintField(2, 2))),
    ]);
    const d = deps(store, fetchImpl);
    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(1);
    expect(d.publisher.calls).toHaveLength(1);
  });

  it('skips publishing when the zap request names no relays', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1, { zapRequest: zapRequest([]) }));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(1);
    expect(d.publisher.calls).toEqual([]);
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  it('logs publish_failed and still settles when no relay accepts the receipt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    d.publisher.ok = false;
    await runSparkInvoiceTick(d);
    expect(d.publisher.calls).toHaveLength(1);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({
        event: 'spark.receipt.publish_failed',
        paymentHash: row(1).paymentHash,
      }),
    );
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  it('does not log publish_failed when a relay accepts the receipt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    await runSparkInvoiceTick(d);
    expect(events(warn).some((e) => e['event'] === 'spark.receipt.publish_failed')).toBe(false);
  });

  it('still settles when publishing fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    vi.spyOn(d.publisher, 'publish').mockRejectedValue(new Error('relay down'));
    await runSparkInvoiceTick(d);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'spark.receipt.publish_failed' }),
    );
    expect(d.ingested).toHaveLength(1);
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  it('keeps a row open when its zap request cannot become a receipt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1, { zapRequest: '{' }));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    await runSparkInvoiceTick(d);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'spark.receipt.invalid', paymentHash: row(1).paymentHash }),
    );
    expect(d.ingested).toEqual([]);
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
  });

  it('keeps the row open and does not publish when the ingest did not credit the receipt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const ingested: NostrEventFrame[] = [];
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])), {
      ingest: async (event) => {
        ingested.push(event);
        return false;
      },
    });
    await runSparkInvoiceTick(d);
    expect(ingested).toHaveLength(1);
    expect(d.publisher.calls).toEqual([]);
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({
        event: 'spark.receipt.not_credited',
        paymentHash: row(1).paymentHash,
      }),
    );

    await runSparkInvoiceTick(d);
    expect(ingested).toHaveLength(2);
  });

  it('keeps the row open when crediting failed after the claim, and retries with the same receipt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const claimed = new Map<string, string>();
    const ingested: NostrEventFrame[] = [];
    let failCredit = true;
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])), {
      ingest: async (event) => {
        ingested.push(event);
        if (!claimed.has(row(1).paymentHash)) {
          claimed.set(row(1).paymentHash, event.id);
        }
        return !failCredit;
      },
      claims: { zapPaymentReceiptId: async (hash) => claimed.get(hash) },
    });
    await runSparkInvoiceTick(d);
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
    expect(d.publisher.calls).toEqual([]);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'spark.receipt.not_credited' }),
    );

    failCredit = false;
    await runSparkInvoiceTick(d);
    expect(ingested).toHaveLength(2);
    expect(ingested[1]?.id).toBe(ingested[0]?.id);
    expect(d.publisher.calls).toHaveLength(1);
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  it('settles without publishing when another receipt already claimed the payment hash', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    d.claimed.set(row(1).paymentHash, 'f0'.repeat(32));
    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(1);
    expect(d.publisher.calls).toEqual([]);
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  it('settles without publishing when the ingest reports the receipt indexed but another receipt owns the claim', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])), {
      ingest: async () => true,
      claims: { zapPaymentReceiptId: async () => 'f0'.repeat(32) },
    });
    await runSparkInvoiceTick(d);
    expect(d.publisher.calls).toEqual([]);
    expect(await store.listOpen(new Date(0))).toEqual([]);
  });

  it('keeps the row open when the ingest reports the receipt credited but no receipt holds the claim', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])), {
      ingest: async () => true,
      claims: { zapPaymentReceiptId: async () => undefined },
    });
    await runSparkInvoiceTick(d);
    expect(d.publisher.calls).toEqual([]);
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
  });

  it('does not log settled when another tick settled the row first', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    vi.spyOn(store, 'markSettled').mockResolvedValue(false);
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])));
    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(1);
    expect(events(warn).some((e) => e['event'] === 'spark.invoice.settled')).toBe(false);
  });
});

function freshState(): SparkWorkerState {
  return { refusals: new Map(), recovery: { pass: 0, after: null, dueAt: 0 } };
}

describe('runSparkInvoiceTick refused receipts', () => {
  it('hands the ingest the row the receipt was built from and the time of the stored transfer', async () => {
    const paidAt = new Date(NOW - 500);
    const store = new InMemorySparkInvoiceStore(new Map([['spark1inv1', paidAt]]));
    await store.issue(row(1));
    await store.issue(row(2));
    const ingest = vi.fn<SparkWorkerDeps['ingest']>(async () => false);
    const d = deps(
      store,
      operator(
        new Map([
          ['spark1inv1', { status: 2 }],
          ['spark1inv2', { status: 2 }],
        ]),
      ),
      { ingest },
    );
    await runSparkInvoiceTick(d);
    expect(ingest.mock.calls.map((call) => call[1])).toEqual([
      { paymentHash: row(1).paymentHash, receiverPubkey: OWNER, paidAt },
      { paymentHash: row(2).paymentHash, receiverPubkey: OWNER, paidAt: null },
    ]);
  });

  it('tries a refused receipt again with growing delays and gives up, logged once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1));
    let clock = NOW;
    const tries: number[] = [];
    const d = deps(store, operator(new Map([['spark1inv1', { status: 2 }]])), {
      now: () => clock,
      ingest: async () => {
        tries.push(clock);
        return false;
      },
    });
    const state = freshState();
    // Two hours of ticks; the row stays in the window as if it were handed out again.
    for (; clock < NOW + 2 * SPARK_INVOICE_WINDOW_MS; clock += SPARK_WORKER_INTERVAL_MS) {
      await store.issue(row(1, { createdAt: new Date(clock) }));
      await runSparkInvoiceTick(d, state);
    }
    expect(tries).toHaveLength(SPARK_RECEIPT_MAX_REFUSALS);
    const gaps = tries.slice(1).map((at, i) => at - (tries[i] ?? 0));
    expect(gaps.slice(0, 4)).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(Math.max(...gaps)).toBe(SPARK_RECEIPT_MAX_DELAY_MS);
    expect((tries.at(-1) ?? 0) - NOW).toBeGreaterThan(SPARK_INVOICE_WINDOW_MS);
    const logged = events(warn).map((e) => e['event']);
    expect(logged.filter((e) => e === 'spark.receipt.not_credited')).toHaveLength(
      SPARK_RECEIPT_MAX_REFUSALS,
    );
    expect(events(warn).filter((e) => e['event'] === 'spark.receipt.given_up')).toEqual([
      expect.objectContaining({
        paymentHash: row(1).paymentHash,
        refusals: SPARK_RECEIPT_MAX_REFUSALS,
      }),
    ]);
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
  });

  it('counts a receipt that cannot be built and forgets the refusals of a settled row', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issue(row(1, { zapRequest: '{' }));
    await store.issue(row(2));
    const state = freshState();
    state.refusals.set(row(2).paymentHash, { count: 3, retryAt: NOW, pass: 0 });
    const d = deps(
      store,
      operator(
        new Map([
          ['spark1inv1', { status: 2 }],
          ['spark1inv2', { status: 2 }],
        ]),
      ),
    );
    await runSparkInvoiceTick(d, state);
    expect([...state.refusals]).toEqual([
      [row(1).paymentHash, { count: 1, retryAt: NOW + SPARK_WORKER_INTERVAL_MS, pass: 0 }],
    ]);
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
  });

  it('drops the refusals of rows neither the window nor a whole recovery pass reads', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const old = NOW - 2 * SPARK_INVOICE_WINDOW_MS;
    const store = new InMemorySparkInvoiceStore(new Map([['spark1inv2', new Date(old)]]));
    // In the window, in the recovery pass, and past the window without a stored transfer.
    await store.issue(row(1, { createdAt: new Date(NOW) }));
    await store.issue(row(2, { createdAt: new Date(old) }));
    await store.issue(row(3, { createdAt: new Date(old) }));
    let clock = NOW;
    const d = deps(store, operator(new Map()), { now: () => clock });
    const state = freshState();
    const refusal = { count: SPARK_RECEIPT_MAX_REFUSALS, retryAt: Number.POSITIVE_INFINITY };
    for (const n of [1, 2, 3, 4]) {
      state.refusals.set(row(n).paymentHash, { ...refusal, pass: 0 });
    }

    // Noted during the pass that ends here, so every entry is kept once more.
    await runSparkInvoiceTick(d, state);
    expect(state.recovery.pass).toBe(1);
    expect(state.refusals.size).toBe(4);

    clock = NOW + SPARK_RECOVERY_PAUSE_MS;
    await runSparkInvoiceTick(d, state);
    expect(state.recovery.pass).toBe(2);
    expect([...state.refusals.keys()]).toEqual([row(1).paymentHash, row(2).paymentHash]);
    // A row that is still read keeps its count, so a given-up receipt is not tried again.
    expect(state.refusals.get(row(2).paymentHash)).toEqual({ ...refusal, pass: 1 });
  });
});

describe('runSparkInvoiceTick recovery', () => {
  const OLD = NOW - 72 * 60 * 60_000;

  it('settles an old paid row once, however often it runs', async () => {
    const paidAt = new Date(OLD + 60_000);
    const store = new InMemorySparkInvoiceStore(new Map([['spark1inv1', paidAt]]));
    await store.issue(row(1, { createdAt: new Date(OLD) }));
    // Never paid by a stored transfer: the coordinator is not asked about it.
    await store.issue(row(2, { createdAt: new Date(OLD) }));
    const fetchImpl = operator(
      new Map([
        ['spark1inv1', { status: 2 }],
        ['spark1inv2', { status: 2 }],
      ]),
    );
    const d = deps(store, fetchImpl);
    await runSparkInvoiceTick(d);
    await runSparkInvoiceTick(d);
    expect(d.ingested).toHaveLength(1);
    expect(d.publisher.calls).toHaveLength(1);
    expect(fetchImpl.batches).toEqual([['spark1inv1']]);
    expect((await store.listOpen(new Date(0))).map((r) => r.invoice)).toEqual(['spark1inv2']);
  });

  it('credits nothing while the coordinator does not report the invoice finalized', async () => {
    const store = new InMemorySparkInvoiceStore(new Map([['spark1inv1', new Date(OLD)]]));
    await store.issue(row(1, { createdAt: new Date(OLD) }));
    const d = deps(store, operator(new Map([['spark1inv1', { status: 1 }]])));
    await runSparkInvoiceTick(d);
    expect(d.ingested).toEqual([]);
    expect(await store.listOpen(new Date(0))).toHaveLength(1);
  });

  it('reads one bounded page per interval and pauses after the last one', async () => {
    const store = new InMemorySparkInvoiceStore();
    for (let n = 1; n <= SPARK_RECOVERY_PAGE + 1; n += 1) {
      await store.issue(row(n, { createdAt: new Date(OLD + n) }));
    }
    const list = vi.spyOn(store, 'listSentBefore');
    let clock = NOW;
    const d = deps(store, operator(new Map()), { now: () => clock });
    const state = freshState();
    const since = (at: number): Date => new Date(at - SPARK_RECOVERY_MAX_AGE_MS);
    const before = (at: number): Date => new Date(at - SPARK_INVOICE_WINDOW_MS);

    await runSparkInvoiceTick(d, state);
    clock = NOW + SPARK_RECOVERY_INTERVAL_MS - 1;
    await runSparkInvoiceTick(d, state);
    expect(list.mock.calls).toEqual([[since(NOW), before(NOW), null, SPARK_RECOVERY_PAGE]]);

    clock = NOW + SPARK_RECOVERY_INTERVAL_MS;
    await runSparkInvoiceTick(d, state);
    expect(list.mock.calls[1]).toEqual([
      since(clock),
      before(clock),
      {
        createdAt: new Date(OLD + SPARK_RECOVERY_PAGE),
        paymentHash: row(SPARK_RECOVERY_PAGE).paymentHash,
      },
      SPARK_RECOVERY_PAGE,
    ]);

    const lastPage = clock;
    clock = lastPage + SPARK_RECOVERY_PAUSE_MS - 1;
    await runSparkInvoiceTick(d, state);
    expect(list).toHaveBeenCalledTimes(2);
    clock = lastPage + SPARK_RECOVERY_PAUSE_MS;
    await runSparkInvoiceTick(d, state);
    expect(list.mock.calls[2]?.[2]).toBeNull();
  });

  it('leaves out a paid row issued more than 90 days ago', async () => {
    const oldest = NOW - SPARK_RECOVERY_MAX_AGE_MS;
    const store = new InMemorySparkInvoiceStore(
      new Map([
        ['spark1inv1', new Date(OLD)],
        ['spark1inv2', new Date(OLD)],
      ]),
    );
    await store.issue(row(1, { createdAt: new Date(oldest - 1) }));
    await store.issue(row(2, { createdAt: new Date(oldest + 1) }));
    const fetchImpl = operator(
      new Map([
        ['spark1inv1', { status: 2 }],
        ['spark1inv2', { status: 2 }],
      ]),
    );
    const d = deps(store, fetchImpl);
    await runSparkInvoiceTick(d);
    expect(fetchImpl.batches).toEqual([['spark1inv2']]);
    expect((await store.listOpen(new Date(0))).map((r) => r.invoice)).toEqual(['spark1inv1']);
  });

  it('logs a failed recovery read without failing the tick', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    vi.spyOn(store, 'listSentBefore').mockRejectedValue(new Error('db down'));
    await expect(runSparkInvoiceTick(deps(store, operator(new Map())))).resolves.toBeUndefined();
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'spark.recovery.failed', name: 'Error' }),
    );
  });
});

describe('runSparkInvoiceTick member invoices', () => {
  const MEMBER_ID = '00000000-0000-4000-8000-000000000001';

  function memberRow(
    n: number,
    partial: Partial<MemberSparkInvoiceIssue> = {},
  ): MemberSparkInvoiceIssue {
    return {
      invoice: `spark1pay${n}`,
      kind: 'pay',
      accountId: MEMBER_ID,
      receiverPubkey: OWNER,
      amountSats: 21,
      createdAt: new Date(NOW - 1000),
      expiresAt: new Date(NOW - 1000 + SPARK_INVOICE_WINDOW_MS),
      ...partial,
    };
  }

  /** The real receive push over an in-memory outbox, for an owner with a live device. */
  function realNotify(push: InMemoryPushStore): SparkWorkerDeps['notifyPayment'] {
    const owner = { id: MEMBER_ID, name: 'Bea' } as Account;
    return (payment) =>
      notifyPaymentReceived(
        {
          auth: {
            getAccountByVerifiedSparkPubkey: async (pubkey) =>
              pubkey === OWNER ? owner : undefined,
            getAccountByPubkey: async () => undefined,
            getNostrPublicKey: async () => undefined,
          },
          pushStore: push,
          hasLiveDevice: async () => true,
          notifications: { unreadCount: async () => 0 },
          inboxUnreadCount: async () => 0,
          now: () => NOW,
        },
        payment,
      );
  }

  it('pushes once for a finalized member invoice, keyed by the SHA-256 of the invoice', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    const replies = new Map<string, Reply>([['spark1pay1', { status: 1 }]]);
    const fetchImpl = operator(replies);
    const notifyPayment = vi.fn<(payment: PaymentReceived) => Promise<'queued'>>(
      async () => 'queued',
    );
    const d = deps(store, fetchImpl, { notifyPayment });

    await runSparkInvoiceTick(d);
    expect(notifyPayment).not.toHaveBeenCalled();

    replies.set('spark1pay1', { status: 2, transferId: Uint8Array.of(0xab) });
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledWith({
      paymentHash: createHash('sha256').update('spark1pay1').digest('hex'),
      userPubkey: OWNER,
      amountSats: 21,
      zapRequest: null,
    });
    expect(await store.listOpenMember(new Date(NOW))).toEqual([]);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'payment_received', outcome: 'queued', kind: 'pay' }),
    );

    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(1);
    expect(fetchImpl.batches).toEqual([['spark1pay1'], ['spark1pay1']]);
    expect(d.ingested).toEqual([]);
  });

  it('marks the row notified for an outcome that queued nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    const notifyPayment = vi.fn(async () => 'no_device' as const);
    const d = deps(store, operator(new Map([['spark1pay1', { status: 2 }]])), { notifyPayment });
    await runSparkInvoiceTick(d);
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(1);
  });

  it('enqueues one push across repeated ticks when a call rejects after queueing it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const push = new InMemoryPushStore();
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    const real = realNotify(push);
    let calls = 0;
    // The first call queues the push and then fails, so the row goes back to open.
    const notifyPayment: SparkWorkerDeps['notifyPayment'] = async (payment) => {
      calls += 1;
      const outcome = await real(payment);
      if (calls === 1) {
        throw new Error('db down after enqueue');
      }
      return outcome;
    };
    const fetchImpl = operator(new Map([['spark1pay1', { status: 2 }]]));
    await runSparkInvoiceTick(deps(store, fetchImpl, { notifyPayment }));
    expect(await store.listRetryMember(new Date(NOW))).toHaveLength(1);
    await runSparkInvoiceTick(deps(store, fetchImpl, { notifyPayment }));
    await runSparkInvoiceTick(deps(store, fetchImpl, { notifyPayment }));
    expect(calls).toBe(2);
    expect(await store.listRetryMember(new Date(NOW + MEMBER_SPARK_CLAIM_LEASE_MS))).toEqual([]);
    const outbox = await push.listAllOutbox(10);
    expect(outbox).toHaveLength(1);
    expect(JSON.parse(outbox[0]?.payload ?? '{}')).toMatchObject({
      title: '21.gifts',
      body: 'You received 21 sats.',
      url: '/wallet',
    });
    expect(await store.listOpenMember(new Date(NOW))).toEqual([]);
  });

  it('never pushes for an unpaid invoice, and prunes it once expired', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    await store.issueMember(memberRow(2, { expiresAt: new Date(NOW) }));
    const notifyPayment = vi.fn(async () => 'queued' as const);
    const fetchImpl = operator(
      new Map<string, Reply>([
        ['spark1pay1', { status: 0 }],
        ['spark1pay2', { status: 2 }],
      ]),
    );
    const d = deps(store, fetchImpl, { notifyPayment });
    await runSparkInvoiceTick(d);
    expect(notifyPayment).not.toHaveBeenCalled();
    expect(fetchImpl.batches).toEqual([['spark1pay1']]);

    await runSparkInvoiceTick({ ...d, now: () => NOW - 1000 + SPARK_INVOICE_WINDOW_MS });
    expect(fetchImpl.batches).toHaveLength(1);
    expect(await store.pruneMember(new Date(0))).toBe(0);
    expect(await store.listOpenMember(new Date(0))).toEqual([]);
  });

  it('logs a rejected push and retries the row on the next tick', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    const notifyPayment = vi
      .fn<(payment: PaymentReceived) => Promise<'queued'>>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce('queued');
    const fetchImpl = operator(new Map([['spark1pay1', { status: 2 }]]));
    const d = deps(store, fetchImpl, { notifyPayment });
    await runSparkInvoiceTick(d);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'payment_received.failed', kind: 'pay' }),
    );
    expect(events(warn).some((e) => e['event'] === 'payment_received.release_failed')).toBe(false);
    expect(await store.listRetryMember(new Date(NOW))).toHaveLength(1);
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(2);
    // The retry does not ask the coordinator again.
    expect(fetchImpl.batches).toEqual([['spark1pay1']]);
    expect(await store.listOpenMember(new Date(NOW))).toEqual([]);
    expect(await store.listRetryMember(new Date(NOW + MEMBER_SPARK_CLAIM_LEASE_MS))).toEqual([]);
  });

  it('retries a push that failed just before expiry instead of deleting the row first', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    const expiresAt = NOW + 1000;
    await store.issueMember(memberRow(1, { expiresAt: new Date(expiresAt) }));
    const notifyPayment = vi
      .fn<(payment: PaymentReceived) => Promise<'queued'>>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce('queued');
    const fetchImpl = operator(new Map([['spark1pay1', { status: 2 }]]));
    let clock = NOW;
    const d = deps(store, fetchImpl, { notifyPayment, now: () => clock });
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(1);

    // The next tick runs after expiresAt: the row is kept and its push retried.
    clock = expiresAt + SPARK_WORKER_INTERVAL_MS;
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(2);
    expect(fetchImpl.batches).toEqual([['spark1pay1']]);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'payment_received', outcome: 'queued', kind: 'pay' }),
    );

    // Pushed, the expired row goes on the next prune.
    expect(await store.pruneMember(new Date(clock))).toBe(1);
  });

  it('stops retrying a finalized row once its retry window after expiry has ended', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    const expiresAt = NOW + 1000;
    await store.issueMember(memberRow(1, { expiresAt: new Date(expiresAt) }));
    const notifyPayment = vi
      .fn<(payment: PaymentReceived) => Promise<'queued'>>()
      .mockRejectedValue(new Error('db down'));
    let clock = NOW;
    const d = deps(store, operator(new Map([['spark1pay1', { status: 2 }]])), {
      notifyPayment,
      now: () => clock,
    });
    await runSparkInvoiceTick(d);
    clock = expiresAt + MEMBER_SPARK_PUSH_RETRY_MS - 1;
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(2);

    clock = expiresAt + MEMBER_SPARK_PUSH_RETRY_MS;
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(2);
    expect(await store.listRetryMember(new Date(0))).toEqual([]);
    expect(await store.pruneMember(new Date(Number.MAX_SAFE_INTEGER))).toBe(0);
  });

  it('logs a failed hand-back and retries the row once its claim lease ends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    vi.spyOn(store, 'releaseMemberNotified').mockRejectedValueOnce(new Error('db still down'));
    const notifyPayment = vi
      .fn<(payment: PaymentReceived) => Promise<'queued'>>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce('queued');
    let clock = NOW;
    const d = deps(store, operator(new Map([['spark1pay1', { status: 2 }]])), {
      notifyPayment,
      now: () => clock,
    });
    await runSparkInvoiceTick(d);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({
        event: 'payment_received.release_failed',
        kind: 'pay',
        name: 'Error',
      }),
    );

    // Still claimed: no retry until the lease ends.
    clock = NOW + MEMBER_SPARK_CLAIM_LEASE_MS - 1;
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(1);

    clock = NOW + MEMBER_SPARK_CLAIM_LEASE_MS;
    await runSparkInvoiceTick(d);
    expect(notifyPayment).toHaveBeenCalledTimes(2);
    expect(await store.listRetryMember(new Date(clock + MEMBER_SPARK_CLAIM_LEASE_MS))).toEqual([]);
  });

  it('retries a claim whose push call never returned once its lease ends', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    // A process that stopped right after its claim.
    expect(await store.claimMemberNotified('spark1pay1', new Date(NOW))).toBe(true);
    const notifyPayment = vi.fn(async () => 'queued' as const);
    const fetchImpl = operator(new Map([['spark1pay1', { status: 2 }]]));
    await runSparkInvoiceTick(
      deps(store, fetchImpl, { notifyPayment, now: () => NOW + MEMBER_SPARK_CLAIM_LEASE_MS }),
    );
    expect(notifyPayment).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('logs a failed completion and does not push twice when the row is retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const push = new InMemoryPushStore();
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    vi.spyOn(store, 'completeMemberNotified').mockRejectedValueOnce(new Error('db down'));
    const real = realNotify(push);
    const outcomes: string[] = [];
    const notifyPayment: SparkWorkerDeps['notifyPayment'] = async (payment) => {
      const outcome = await real(payment);
      outcomes.push(outcome);
      return outcome;
    };
    let clock = NOW;
    const d = deps(store, operator(new Map([['spark1pay1', { status: 2 }]])), {
      notifyPayment,
      now: () => clock,
    });
    await runSparkInvoiceTick(d);
    expect(events(warn)).toContainEqual(
      expect.objectContaining({ event: 'payment_received.complete_failed', kind: 'pay' }),
    );
    clock = NOW + MEMBER_SPARK_CLAIM_LEASE_MS;
    await runSparkInvoiceTick(d);
    expect(outcomes).toEqual(['queued', 'duplicate']);
    expect(await push.listAllOutbox(10)).toHaveLength(1);
    expect(await store.listRetryMember(new Date(clock + MEMBER_SPARK_CLAIM_LEASE_MS))).toEqual([]);
  });

  it('does not push for a row that expired during the coordinator call', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    let clock = NOW;
    const answer = operator(new Map([['spark1pay1', { status: 2 }]]));
    const fetchImpl: SparkWorkerDeps['fetchImpl'] = async (url, init) => {
      clock = NOW - 1000 + SPARK_INVOICE_WINDOW_MS;
      return answer(url, init);
    };
    const notifyPayment = vi.fn(async () => 'queued' as const);
    await runSparkInvoiceTick(deps(store, fetchImpl, { notifyPayment, now: () => clock }));
    expect(answer.batches).toEqual([['spark1pay1']]);
    expect(notifyPayment).not.toHaveBeenCalled();
    expect(await store.pruneMember(new Date(clock))).toBe(1);
  });

  it('does not push for a row dropped at the cap during the coordinator call', async () => {
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(0));
    const answer = operator(new Map([['spark1pay0', { status: 2 }]]));
    const fetchImpl: SparkWorkerDeps['fetchImpl'] = async (url, init) => {
      for (let n = 1; n <= MEMBER_SPARK_INVOICE_CAP; n += 1) {
        await store.issueMember(memberRow(n, { createdAt: new Date(NOW) }));
      }
      return answer(url, init);
    };
    const notifyPayment = vi.fn(async () => 'queued' as const);
    await runSparkInvoiceTick(deps(store, fetchImpl, { notifyPayment }));
    expect(answer.batches).toEqual([['spark1pay0']]);
    expect(notifyPayment).not.toHaveBeenCalled();
    const open = (await store.listOpenMember(new Date(NOW))).map((member) => member.invoice);
    expect(open).toHaveLength(MEMBER_SPARK_INVOICE_CAP);
    expect(open).not.toContain('spark1pay0');
  });

  it('skips a failed member batch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1));
    const notifyPayment = vi.fn(async () => 'queued' as const);
    const fetchImpl = vi.fn(async () => new Response('', { status: 503 }));
    await runSparkInvoiceTick(deps(store, fetchImpl, { notifyPayment }));
    expect(notifyPayment).not.toHaveBeenCalled();
    expect(events(warn)).toContainEqual(expect.objectContaining({ event: 'spark.query.failed' }));
  });
});

describe('startSparkInvoiceWorker', () => {
  it('ticks now and on the interval without overlapping, and stops', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const listOpen = vi.fn(
      () =>
        new Promise<never[]>((resolve) => {
          release = () => resolve([]);
        }),
    );
    const store: SparkInvoiceStore = {
      issue: vi.fn(),
      listOpen,
      listByPaymentHashes: vi.fn(),
      listSentBefore: vi.fn(async () => ({ rows: [], next: null })),
      sentAt: vi.fn(),
      sentTransferId: vi.fn(),
      markSettled: vi.fn(),
      issueMember: vi.fn(),
      listOpenMember: vi.fn(async () => []),
      listRetryMember: vi.fn(async () => []),
      claimMemberNotified: vi.fn(),
      releaseMemberNotified: vi.fn(),
      completeMemberNotified: vi.fn(),
      pruneMember: vi.fn(async () => 0),
    };
    const handle = startSparkInvoiceWorker(deps(store, vi.fn()));
    expect(listOpen).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SPARK_WORKER_INTERVAL_MS * 3);
    expect(listOpen).toHaveBeenCalledTimes(1);
    release?.();
    await vi.advanceTimersByTimeAsync(SPARK_WORKER_INTERVAL_MS);
    expect(listOpen).toHaveBeenCalledTimes(2);
    handle.stop();
    release?.();
    await vi.advanceTimersByTimeAsync(SPARK_WORKER_INTERVAL_MS * 3);
    expect(listOpen).toHaveBeenCalledTimes(2);
  });

  it('logs a failed tick and keeps running', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const listOpen = vi.fn(() => Promise.reject(new Error('db down')));
    const store: SparkInvoiceStore = {
      issue: vi.fn(),
      listOpen,
      listByPaymentHashes: vi.fn(),
      listSentBefore: vi.fn(async () => ({ rows: [], next: null })),
      sentAt: vi.fn(),
      sentTransferId: vi.fn(),
      markSettled: vi.fn(),
      issueMember: vi.fn(),
      listOpenMember: vi.fn(),
      listRetryMember: vi.fn(),
      claimMemberNotified: vi.fn(),
      releaseMemberNotified: vi.fn(),
      completeMemberNotified: vi.fn(),
      pruneMember: vi.fn(),
    };
    const handle = startSparkInvoiceWorker(deps(store, vi.fn()), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(listOpen).toHaveBeenCalledTimes(2);
    expect(events(warn).filter((e) => e['event'] === 'spark.worker.tick.failed')).toHaveLength(2);
    handle.stop();
  });
});

describe('startMemberSparkInvoicePrune', () => {
  const MEMBER_ID = '00000000-0000-4000-8000-000000000001';

  function memberRow(n: number, expiresAt: number): MemberSparkInvoiceIssue {
    return {
      invoice: `spark1pay${n}`,
      kind: 'pay',
      accountId: MEMBER_ID,
      receiverPubkey: OWNER,
      amountSats: 21,
      createdAt: new Date(expiresAt - SPARK_INVOICE_WINDOW_MS),
      expiresAt: new Date(expiresAt),
    };
  }

  it('deletes rows stored while free payments were on once they expire, with the feature off', async () => {
    vi.useFakeTimers();
    let clock = NOW;
    const store = new InMemorySparkInvoiceStore();
    await store.issueMember(memberRow(1, NOW));
    await store.issueMember(memberRow(2, NOW + 30 * 60_000));
    const handle = startMemberSparkInvoicePrune({ store, now: () => clock });
    await vi.advanceTimersByTimeAsync(0);
    expect(await store.listOpenMember(new Date(0))).toEqual([
      expect.objectContaining({ invoice: 'spark1pay2' }),
    ]);
    clock = NOW + MEMBER_SPARK_INVOICE_PRUNE_INTERVAL_MS;
    await vi.advanceTimersByTimeAsync(MEMBER_SPARK_INVOICE_PRUNE_INTERVAL_MS);
    expect(await store.listOpenMember(new Date(0))).toEqual([]);
    expect(await store.pruneMember(new Date(Number.MAX_SAFE_INTEGER))).toBe(0);
    handle.stop();
  });

  it('prunes now and on the interval without overlapping, and stops', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const pruneMember = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          release = () => resolve(0);
        }),
    );
    const handle = startMemberSparkInvoicePrune({ store: { pruneMember }, now: () => NOW }, 1000);
    expect(pruneMember).toHaveBeenCalledTimes(1);
    expect(pruneMember).toHaveBeenCalledWith(new Date(NOW));
    await vi.advanceTimersByTimeAsync(3000);
    expect(pruneMember).toHaveBeenCalledTimes(1);
    release?.();
    await vi.advanceTimersByTimeAsync(1000);
    expect(pruneMember).toHaveBeenCalledTimes(2);
    handle.stop();
    release?.();
    await vi.advanceTimersByTimeAsync(3000);
    expect(pruneMember).toHaveBeenCalledTimes(2);
  });

  it('logs a failed prune and keeps running', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pruneMember = vi.fn(() => Promise.reject(new Error('db down')));
    const handle = startMemberSparkInvoicePrune({ store: { pruneMember }, now: () => NOW }, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pruneMember).toHaveBeenCalledTimes(2);
    expect(
      events(warn).filter((e) => e['event'] === 'spark.member_invoice.prune_failed'),
    ).toHaveLength(2);
    handle.stop();
  });
});
