/**
 * What the api learns from its sources without a request or a tick
 * (`docs/shop-stablecoin-payment.md`, EVM events): a deposit from the chain,
 * an order's statuses from Orchestra's event stream. The payer pays and
 * reports nothing unless a test says so. Two tests lose the events instead
 * and show that the watcher still finds the change.
 */

import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  Control,
  openPayerPayment,
  paymentStatus,
  sticker,
  verifiedShop,
  walletHttp,
} from './fixtures';
import type { ShopBehaviour, TransferResult } from './stand-ins/control-types';
import { V2Wallet, type V2Details, type V2PayRequest } from './v2-client';

/** Longest time from a change at its source to the stored payment. */
const EVENT_MS = 5_000;
/** Longest time the watcher's reads may take to find a change no event told of. */
const SAFETY_NET_MS = 90_000;

test.afterEach(async ({ request }) => {
  expect(await new Control(request).violations()).toEqual([]);
});

/** A payer who has the details of one token. */
interface Payer {
  control: Control;
  username: string;
  payment: string;
  wallet: V2Wallet;
  details: V2Details;
  /** The fields of the details' EIP-681 URI. */
  to: { chainId: number; token: string; to: string; amount: string };
}

/**
 * Open an amount and get the details of a token.
 *
 * @param request - Playwright request context of the api.
 * @param prefix - Leading part of the shop's username.
 * @param amountSats - The amount.
 * @param method - EVM method.
 * @param behaviour - How the stand-ins treat the shop.
 * @returns The payer.
 */
async function payer(
  request: APIRequestContext,
  prefix: string,
  amountSats: number,
  method: string,
  behaviour: Partial<ShopBehaviour>,
): Promise<Payer> {
  const control = new Control(request);
  const { username } = await verifiedShop(request, prefix);
  await control.behave(username, behaviour);
  const { payment } = await openPayerPayment(request, username, amountSats);
  const wallet = new V2Wallet(walletHttp(request));
  const scan = await wallet.scan(sticker(username));
  const answer = await wallet.details(scan.body as V2PayRequest, method, 'USDT');
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  const details = answer.body as V2Details;
  const [, token = '', chainId = '', to = '', amount = ''] =
    /^ethereum:(0x[0-9a-f]{40})@([0-9]+)\/transfer\?address=(0x[0-9a-f]{40})&uint256=([0-9]+)$/.exec(
      details.uri ?? '',
    ) ?? [];
  return {
    control,
    username,
    payment,
    wallet,
    details,
    to: { chainId: Number(chainId), token, to, amount },
  };
}

/** Wait until the stored payment has a status. */
async function becomes(
  request: APIRequestContext,
  payment: string,
  status: string,
  timeout: number,
): Promise<void> {
  await expect
    .poll(async () => (await paymentStatus(request, payment)).paymentStatus, {
      timeout,
      intervals: [200],
    })
    .toBe(status);
}

/** Sign the transfer of the details as a raw transaction of a fresh payer. */
function signed({ to }: Payer): Promise<`0x${string}`> {
  const address = to.to.slice(2).padStart(64, '0');
  const amount = BigInt(to.amount).toString(16).padStart(64, '0');
  return privateKeyToAccount(`0x${randomBytes(32).toString('hex')}`).signTransaction({
    type: 'eip1559',
    chainId: to.chainId,
    to: to.token as `0x${string}`,
    data: `0xa9059cbb${address}${amount}`,
    value: 0n,
    nonce: 0,
    gas: 100_000n,
    maxFeePerGas: 3_000_000_000n,
    maxPriorityFeePerGas: 1_500_000_000n,
  });
}

/** The payer pays and reports nothing; the payment is accepted from the chain's event. */
async function paid(request: APIRequestContext, given: Payer): Promise<TransferResult> {
  const sent = await given.control.transfer(given.to);
  await becomes(request, given.payment, 'accepted', EVENT_MS);
  return sent;
}

/** The order of a transaction. */
async function orderOf({ control, username }: Payer, txHash: string): Promise<string> {
  const { orders } = await control.state(username);
  return orders.find((order) => order.sourceTxHash === txHash)?.id ?? '';
}

test('Function: startShopEvmEvents — a deposit the payer never reported is accepted within seconds and completes', async ({
  request,
}) => {
  const given = await payer(request, 'evpay', 2_310, 'Polygon', { completeAfterMs: 500 });
  const held = given.wallet.status(given.details, 25);
  await given.control.transfer(given.to);
  await held;
  await expect
    .poll(async () => (await given.wallet.status(given.details)).body, { timeout: 15_000 })
    .toEqual({ version: 2, status: 'Completed' });
  // Nothing had to be looked for.
  expect((await given.control.state(given.username)).historyReads).toBe(0);
});

test('Function: parseEvmLog — the transfer event of a token with 18 decimals names the deposit', async ({
  request,
}) => {
  const given = await payer(request, 'evbsc', 2_320, 'BinanceSmartChain', {
    completeAfterMs: null,
  });
  const { txHash } = await paid(request, given);
  expect(await given.wallet.prove(given.details, { tx: txHash })).toEqual({
    status: 200,
    body: { version: 2, txId: txHash },
  });
});

test('Function: EvmStream — a broadcast transaction is accepted within seconds of its block', async ({
  request,
}) => {
  const given = await payer(request, 'evhex', 2_330, 'Arbitrum', {
    completeAfterMs: null,
    mineAfterMs: 4_000,
  });
  const raw = await signed(given);
  const sentMs = Date.now();
  expect((await given.wallet.prove(given.details, { hex: raw })).status).toBe(503);
  await becomes(request, given.payment, 'accepted', 4_000 + EVENT_MS);
  expect(Date.now() - sentMs).toBeGreaterThanOrEqual(3_900);
});

test('Function: closeLookup — a hash named before the chain knew it is decided by the event', async ({
  request,
}) => {
  const given = await payer(request, 'evearly', 2_340, 'Polygon', {
    completeAfterMs: null,
    mineAfterMs: 3_000,
  });
  const raw = await signed(given);
  const hash = keccak256(raw);
  expect((await given.wallet.prove(given.details, { tx: hash })).status).toBe(503);
  expect((await given.wallet.prove(given.details, { hex: raw })).status).toBe(503);
  await becomes(request, given.payment, 'accepted', 3_000 + EVENT_MS);
  expect(await given.wallet.prove(given.details, { tx: hash })).toEqual({
    status: 200,
    body: { version: 2, txId: hash },
  });
});

test('Function: applyOrderStatus — a refunded order ends the payment within seconds', async ({
  request,
}) => {
  const given = await payer(request, 'evback', 2_350, 'Polygon', { completeAfterMs: null });
  const { txHash } = await paid(request, given);
  await given.control.setOrderStatus(await orderOf(given, txHash), 'refunded');
  await becomes(request, given.payment, 'ended', EVENT_MS);
});

test('Function: readPaymentOrders — the order that replaced another one is followed at once', async ({
  request,
}) => {
  const given = await payer(request, 'evnext', 2_360, 'Polygon', { completeAfterMs: null });
  const { txHash } = await paid(request, given);
  const { successorId } = await given.control.replaceOrder(await orderOf(given, txHash));
  await expect
    .poll(async () => (await given.control.state(given.username)).statusReads[successorId] ?? 0, {
      timeout: EVENT_MS,
      intervals: [200],
    })
    .toBeGreaterThan(0);
  await given.control.setOrderStatus(successorId, 'refunded');
  await becomes(request, given.payment, 'ended', EVENT_MS);
});

test('Function: lookUp — a named hash no event told of is still found', async ({ request }) => {
  test.setTimeout(SAFETY_NET_MS + 30_000);
  const given = await payer(request, 'evlost', 2_370, 'Polygon', {
    completeAfterMs: null,
    mineAfterMs: 3_000,
    silent: true,
  });
  const raw = await signed(given);
  expect((await given.wallet.prove(given.details, { tx: keccak256(raw) })).status).toBe(503);
  expect((await given.wallet.prove(given.details, { hex: raw })).status).toBe(503);
  await becomes(request, given.payment, 'accepted', SAFETY_NET_MS);
});

test('Function: readOrderStatus — a refund no event told of is still found', async ({
  request,
}) => {
  test.setTimeout(SAFETY_NET_MS + 30_000);
  const given = await payer(request, 'evmute', 2_380, 'Polygon', {
    completeAfterMs: null,
    silent: true,
  });
  const { txHash } = await given.control.transfer(given.to);
  expect((await given.wallet.proveUntilDecided(given.details, { tx: txHash })).status).toBe(200);
  await given.control.setOrderStatus(await orderOf(given, txHash), 'refunded');
  await becomes(request, given.payment, 'ended', SAFETY_NET_MS);
});
