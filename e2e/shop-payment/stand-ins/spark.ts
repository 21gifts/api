/**
 * Spark stand-in of the `shop-payment` Playwright project, loaded into the
 * shop api before it starts (`bun --preload`).
 *
 * That api keeps its rows in memory, so it has no wallet transfer store and
 * takes `NO_SHOP_SPARK`. This module gives that object the real
 * `viewerShopSpark` over a viewer that reads the transfers of the stand-ins'
 * control endpoint, so everything behind the viewer runs as in production.
 */

import { decodeSparkAddress, encodeSparkAddress } from '../../../src/lib/spark-address';
import { NO_SHOP_SPARK, viewerShopSpark } from '../../../src/lib/shop-spark';
import type { SparkViewer } from '../../../src/lib/spark-viewer';
import type { SparkTransferRow } from './control-types';
import { CONTROL_URL } from './ports';

/** Identity key of every payer. */
const PAYER = new Uint8Array(Buffer.from(`03${'5'.repeat(64)}`, 'hex'));

async function transfersOf(sparkAddress: string): Promise<SparkTransferRow[]> {
  const answer = await fetch(`${CONTROL_URL}/__control/spark/${sparkAddress}`);
  return ((await answer.json()) as { transfers: SparkTransferRow[] }).transfers;
}

const viewer: SparkViewer = {
  async transfers({ sparkAddress, limit, offset, createdAfter }) {
    const receiver = decodeSparkAddress(sparkAddress)?.identityPublicKey ?? '';
    const rows = (await transfersOf(sparkAddress))
      .filter((row) => createdAfter === undefined || Date.parse(row.createdAt) > +createdAfter)
      .slice(offset, offset + limit);
    return {
      transfers: rows.map((row) => ({
        id: row.id,
        senderIdentityPublicKey: PAYER,
        receiverIdentityPublicKey: new Uint8Array(Buffer.from(receiver, 'hex')),
        status: row.status,
        totalValue: row.amountSats,
        createdTime: new Date(row.createdAt),
        updatedTime: new Date(row.createdAt),
        type: 2,
        sparkInvoice: '',
        senders: [],
        receivers: [],
        leaves: [],
      })),
      offset: offset + rows.length,
      rawCount: rows.length,
    };
  },
  tokenTransactions: () =>
    Promise.resolve({ transactions: [], hasNextPage: false, nextCursor: null, rawCount: 0 }),
  balance: () => Promise.resolve(0),
  // The control endpoint has no stream, so this side of the stand-in looks
  // for the transfers that became final and tells of each once.
  async watchTransfers({ walletPubkey, signal, onEvent }) {
    const final = async (): Promise<SparkTransferRow[]> =>
      (await transfersOf(encodeSparkAddress(walletPubkey))).filter(
        (row) => row.status === 2 && !row.silent,
      );
    // As at the operator, what was final before the stream opened is not told.
    const told = new Set((await final()).map((row) => row.id));
    onEvent({ kind: 'connected' });
    while (!signal.aborted) {
      for (const row of await final()) {
        if (!told.has(row.id)) {
          told.add(row.id);
          onEvent({ kind: 'transfer', transferId: row.id });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  },
};

const spark = viewerShopSpark({ viewer, now: Date.now });

Object.assign(NO_SHOP_SPARK, spark, {
  // The read of the wallet transfer worker, which this api does not run.
  readable: async (walletPubkey: string): Promise<boolean> => {
    const rows = await transfersOf(encodeSparkAddress(walletPubkey));
    const hasData = rows.some((row) => row.stored);
    spark.walletRead('', walletPubkey, hasData);
    return spark.readable(walletPubkey);
  },
});
