/**
 * OpenCryptoPay v2 against the stand-ins (`docs/shop-stablecoin-payment.md`,
 * OpenCryptoPay v2): a wallet that scans the sticker with `version=2`, chooses
 * a method and asset, pays, reports the payment, and reads its status, over
 * Lightning, Spark, a token with 6 decimals, and one with 18.
 */

import { expect, test, type APIRequestContext } from '@playwright/test';
import { decodeBolt11, inspectBolt11, isNip57Invoice } from '../../src/lib/bolt11';
import { encodeSparkAddress } from '../../src/lib/spark-address';
import {
  Control,
  openPayerPayment,
  paymentNotice,
  paymentStatus,
  postWebhook,
  sticker,
  verifiedShop,
  walletHttp,
  type Shop,
} from './fixtures';
import type { TransferResult } from './stand-ins/control-types';
import { PUBLIC_BASE_URL } from './stand-ins/ports';
import { V2Wallet, type V2Details, type V2PayRequest } from './v2-client';

/** `TransferStatus` of the Spark SDK while the sender can still take the sats back. */
const SPARK_SETTLING = 0;
/** `TransferStatus` of the Spark SDK once the sender cannot. */
const SPARK_FINAL = 2;
/** `TransferStatus` of the Spark SDK once the sender has the sats back. */
const SPARK_RETURNED = 7;
/** Orchestra quotes of the v1 offers: four chains with an RPC, USDT and USDC. */
const V1_QUOTES = 8;

test.afterEach(async ({ request }) => {
  expect(await new Control(request).violations()).toEqual([]);
});

/** A shop with an open amount, its wallet's Spark address, and a payer's wallet. */
interface Scene {
  control: Control;
  shop: Shop;
  sparkAddress: string;
  wallet: V2Wallet;
  payment: string;
  request: V2PayRequest;
}

/**
 * Open an amount and scan the sticker.
 *
 * @param request - Playwright request context of the api.
 * @param prefix - Leading part of the shop's username.
 * @param amountSats - The amount.
 * @returns The scene; the viewer reads the shop's wallet.
 */
async function scanned(
  request: APIRequestContext,
  prefix: string,
  amountSats: number,
): Promise<Scene> {
  const control = new Control(request);
  const shop = await verifiedShop(request, prefix);
  const sparkAddress = encodeSparkAddress(shop.sparkPubkey);
  await control.sparkTransfer({ sparkAddress, amountSats: 1, stored: true });
  const { payment } = await openPayerPayment(request, shop.username, amountSats);
  const wallet = new V2Wallet(walletHttp(request));
  const answer = await wallet.scan(sticker(shop.username));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return {
    control,
    shop,
    sparkAddress,
    wallet,
    payment,
    request: answer.body as V2PayRequest,
  };
}

/**
 * Ask for details; expects 200.
 *
 * @param scene - The scene.
 * @param method - Method.
 * @param asset - Asset.
 * @returns The details.
 */
async function detailsOf(scene: Scene, method: string, asset: string): Promise<V2Details> {
  const answer = await scene.wallet.details(scene.request, method, asset);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body as V2Details;
}

/**
 * Pay the EIP-681 URI of details on the chain stand-in.
 *
 * @param scene - The scene.
 * @param details - EVM details.
 * @returns The transfer.
 */
async function payUri(scene: Scene, details: V2Details): Promise<TransferResult> {
  const match =
    /^ethereum:(0x[0-9a-f]{40})@([0-9]+)\/transfer\?address=(0x[0-9a-f]{40})&uint256=([0-9]+)$/.exec(
      details.uri ?? '',
    );
  expect(match, details.uri).not.toBeNull();
  const [, token = '', chainId = '', to = '', amount = ''] = match ?? [];
  return scene.control.transfer({ chainId: Number(chainId), token, to, amount });
}

/**
 * Settle the payment's BOLT11 at the LNURL server and send its signed notice.
 *
 * @param scene - The scene.
 * @param request - Playwright request context of the api.
 */
async function payInvoice(scene: Scene, request: APIRequestContext): Promise<void> {
  const [invoice] = (await scene.control.state(scene.shop.username)).invoices;
  const hash = invoice?.paymentHash ?? '';
  await scene.control.settleInvoice(hash);
  const notice = await postWebhook(request, paymentNotice(scene.shop.sparkPubkey, hash));
  expect(notice.status()).toBe(200);
}

test('Function: ShopPaymentsV2 — a v2 wallet scans, chooses Lightning, and pays the BOLT11', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2ln', 2_100);
  const { control, shop, wallet } = scene;
  expect(scene.request).toMatchObject({
    version: 2,
    id: shop.username,
    callback: `${PUBLIC_BASE_URL}/lnurlp/cb/${shop.username}`,
    minSendable: 2_100_000,
    maxSendable: 2_100_000,
    quote: { payment: scene.payment },
    requestedAmount: { asset: 'BTC', amount: '0.000021' },
  });
  expect(scene.request).not.toHaveProperty('transferAmounts');
  expect(
    scene.request.methods.filter((row) => row.available).map((row) => [row.method, row.proofKinds]),
  ).toEqual([
    ['Lightning', []],
    ['Spark', ['tx']],
    ['Ethereum', ['tx', 'hex', 'userOp']],
    ['Arbitrum', ['tx', 'hex', 'userOp']],
    ['Polygon', ['tx', 'hex', 'userOp']],
    ['BinanceSmartChain', ['tx', 'hex', 'userOp']],
  ]);
  const details = await detailsOf(scene, 'Lightning', 'BTC');
  expect(details.proof).toBeNull();
  // The invoice commits to exactly the metadata of the pay request.
  const pr = details.pr ?? '';
  expect(isNip57Invoice(inspectBolt11(pr)?.descriptionHash ?? null, scene.request.metadata)).toBe(
    true,
  );
  const [invoice] = (await control.state(shop.username)).invoices;
  expect(decodeBolt11(pr)?.paymentHash).toBe(invoice?.paymentHash);
  expect((await wallet.status(details)).body).toEqual({ version: 2, status: 'Pending' });
  await payInvoice(scene, request);
  expect((await wallet.status(details)).body).toEqual({ version: 2, status: 'Completed' });
});

test('Function: ShopSignal — a held status request answers within a second of the signed notice', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2wait', 2_110);
  const details = await detailsOf(scene, 'Lightning', 'BTC');
  let answeredMs = 0;
  const held = scene.wallet.status(details, 25).then((answer) => {
    answeredMs = Date.now();
    return answer;
  });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(answeredMs).toBe(0);
  await payInvoice(scene, request);
  const noticedMs = Date.now();
  expect((await held).body).toEqual({ version: 2, status: 'Completed' });
  expect(answeredMs - noticedMs).toBeLessThan(1_000);
});

test('Function: shopPaymentEventStream — an open page hears of the settlement within a second of the signed notice', async ({
  request,
  baseURL,
}) => {
  const scene = await scanned(request, 'v2events', 2_111);
  // The bytes of a stream without an end: Playwright's own request would wait for all of them.
  const stream = await fetch(
    `${baseURL}/lnurlp/events/${scene.shop.username}?payment=${scene.payment}`,
  );
  expect(stream.status).toBe(200);
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  const until = async (status: string): Promise<Record<string, unknown>> => {
    let text = '';
    for (;;) {
      text += String((await reader.read()).value);
      const data = text.split('\n').find((line) => line.includes(`"paymentStatus":"${status}"`));
      if (data !== undefined) {
        return JSON.parse(data.slice('data: '.length)) as Record<string, unknown>;
      }
    }
  };
  const state = { payment: scene.payment, charge: null, amountSats: 2_111 };
  expect(await until('open')).toMatchObject({ ...state, status: 'Pending' });
  await payInvoice(scene, request);
  const noticedMs = Date.now();
  expect(await until('paid')).toMatchObject({ ...state, status: 'Completed' });
  expect(Date.now() - noticedMs).toBeLessThan(1_000);
  await reader.cancel();
});

/** An open page of the scene's payment. */
interface OpenPage {
  /** Read on until the text of all events holds `part`; returns that text. */
  until: (part: string) => Promise<string>;
  leave: () => Promise<void>;
}

/**
 * Open the event connection of the scene's payment.
 *
 * @param scene - The scene.
 * @param baseURL - Address of the api.
 * @returns The page.
 */
async function openPage(scene: Scene, baseURL: string | undefined): Promise<OpenPage> {
  const stream = await fetch(
    `${baseURL}/lnurlp/events/${scene.shop.username}?payment=${scene.payment}`,
  );
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  return {
    until: async (part) => {
      while (!text.includes(part)) {
        text += String((await reader.read()).value);
      }
      return text;
    },
    leave: () => reader.cancel(),
  };
}

test('Function: confirmShopPayment — a page that is loaded again hears of a settlement whose notice was lost', async ({
  request,
  baseURL,
}) => {
  const scene = await scanned(request, 'v2reload', 2_113);
  await detailsOf(scene, 'Lightning', 'BTC');
  const [invoice] = (await scene.control.state(scene.shop.username)).invoices;
  await scene.control.settleInvoice(invoice?.paymentHash ?? '');
  const openedMs = Date.now();
  const page = await openPage(scene, baseURL);
  const text = await page.until('"paymentStatus":"paid"');
  expect(Date.now() - openedMs).toBeLessThan(1_000);
  expect(text).toContain('"status":"Pending","paymentStatus":"open","comparing":true');
  expect(text).toContain('"status":"Completed","paymentStatus":"paid","comparing":false');
  await page.leave();
});

test('Function: untilRead — a page says that it compares until a source that failed has answered', async ({
  request,
  baseURL,
}) => {
  const scene = await scanned(request, 'v2down', 2_114);
  await detailsOf(scene, 'Lightning', 'BTC');
  await scene.control.behave(scene.shop.username, { verifyDown: true });
  const page = await openPage(scene, baseURL);
  // Two comment lines are ten seconds, longer than one comparison may take.
  await page.until('"comparing":true');
  const failing = await page.until(':\n\n:\n\n');
  expect(failing).not.toContain('"comparing":false');
  await scene.control.behave(scene.shop.username, { verifyDown: false });
  await page.until('"status":"Pending","paymentStatus":"open","comparing":false');
  await page.leave();
});

test('Function: confirmSparkTransfers — a page that is loaded again finds a reported transfer no event told of', async ({
  request,
  baseURL,
}) => {
  const scene = await scanned(request, 'v2unheard', 2_117);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  const { sparkAddress } = scene;
  const sent = await scene.control.sparkTransfer({
    sparkAddress,
    amountSats: 2_117,
    status: SPARK_SETTLING,
    silent: true,
  });
  expect((await scene.wallet.prove(details, { tx: sent.id })).status).toBe(503);
  await scene.control.setSparkStatus(sparkAddress, SPARK_FINAL);
  const openedMs = Date.now();
  const page = await openPage(scene, baseURL);
  await page.until('"status":"Completed","paymentStatus":"paid","comparing":false');
  expect(Date.now() - openedMs).toBeLessThan(5_000);
  await page.leave();
});

test('Function: compareShopPayment — a settled invoice whose notice was lost completes the next status request', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2lost', 2_112);
  const details = await detailsOf(scene, 'Lightning', 'BTC');
  const [invoice] = (await scene.control.state(scene.shop.username)).invoices;
  await scene.control.settleInvoice(invoice?.paymentHash ?? '');
  const askedMs = Date.now();
  expect((await scene.wallet.status(details)).body).toEqual({ version: 2, status: 'Completed' });
  expect(Date.now() - askedMs).toBeLessThan(1_000);
});

test('a status request without a change is held for the full 25 seconds and then answered', async ({
  request,
}) => {
  test.setTimeout(90_000);
  const scene = await scanned(request, 'v2hold', 2_115);
  const details = await detailsOf(scene, 'Lightning', 'BTC');
  const startMs = Date.now();
  const answer = await scene.wallet.status(details, 25);
  expect(answer).toMatchObject({ status: 200, body: { version: 2, status: 'Pending' } });
  expect(Date.now() - startMs).toBeGreaterThanOrEqual(24_900);
});

test('Function: isShopV2 — a repeated version is answered as if it were absent', async ({
  request,
}) => {
  const { shop } = await scanned(request, 'v2twice', 2_120);
  const base = `/.well-known/lnurlp/${shop.username}`;
  for (const query of ['version=2&version=2', 'version=02', 'version=1']) {
    const answer = await request.get(`${base}?${query}`);
    expect(answer.status()).toBe(200);
    expect(await answer.json(), query).not.toHaveProperty('version');
  }
});

test('Function: shopV2Error — no open amount and an unknown username carry their v2 codes', async ({
  request,
}) => {
  const shop = await verifiedShop(request, 'v2none');
  const wallet = new V2Wallet(walletHttp(request));
  const none = await wallet.scan(sticker(shop.username));
  expect(none.status).toBe(404);
  expect(none.body).toMatchObject({
    version: 2,
    status: 'ERROR',
    code: 'NO_PENDING_PAYMENT',
    standard: 'OpenCryptoPay',
  });
  const unknown = await wallet.scan(sticker('v2-nobody-has-this-name'));
  expect(unknown.status).toBe(404);
  expect(unknown.body).toMatchObject({ version: 2, code: 'UNKNOWN_LINK' });
});

test('Function: shopNotFound — a path that is no payment link is UNKNOWN_LINK in v2 only', async ({
  request,
}) => {
  const v2 = await request.get('/no-payment-link?version=2');
  expect(v2.status()).toBe(404);
  expect(await v2.json()).toMatchObject({ version: 2, code: 'UNKNOWN_LINK' });
  const other = await request.get('/no-payment-link');
  expect(other.status()).toBe(404);
  expect(await other.text()).toBe('404 Not Found');
});

test('Function: repeatedShopV2Key — a callback that names a key twice is INVALID_REQUEST', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2key', 2_130);
  const answer = await request.get(
    `/lnurlp/cb/${scene.shop.username}?version=2&quote=${scene.request.quote.id}&method=Spark&method=Polygon&asset=BTC`,
  );
  expect(answer.status()).toBe(400);
  expect(await answer.json()).toMatchObject({ code: 'INVALID_REQUEST', field: 'method' });
});

test('a v2 scan makes no outside call, and a callback quotes only the pair it names', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2quiet', 2_140);
  const { control, shop, wallet } = scene;
  // The v1 offers of the payment are filled in the background; let that end.
  await expect
    .poll(async () => (await control.state(shop.username)).quotes.length, { timeout: 15_000 })
    .toBe(V1_QUOTES);
  const before = await control.state(shop.username);
  for (let scan = 0; scan < 3; scan += 1) {
    const again = await wallet.scan(sticker(shop.username));
    const body = again.body as V2PayRequest;
    // Only the quote id differs: every scan gets its own.
    expect(body.quote.id).not.toBe(scene.request.quote.id);
    expect({ ...body, quote: { ...body.quote, id: scene.request.quote.id } }).toEqual(
      scene.request,
    );
  }
  const after = await control.state(shop.username);
  expect(after.lnurlRequests).toBe(before.lnurlRequests);
  expect(after.quotes).toEqual(before.quotes);

  // Two callbacks at once get the same details from one Orchestra quote.
  const [first, second] = await Promise.all([
    detailsOf(scene, 'Polygon', 'USDC'),
    detailsOf(scene, 'polygon', 'usdc'),
  ]);
  expect(second).toEqual(first);
  const added = (await control.state(shop.username)).quotes.filter(
    (quote) => !before.quotes.some((row) => row.quoteId === quote.quoteId),
  );
  expect(added.map((quote) => [quote.sourceChain, quote.asset])).toEqual([['polygon', 'USDC']]);
});

/**
 * Pay with a token from the scan to the completed status.
 *
 * @param scene - The scene.
 * @param method - EVM method.
 * @param asset - Token.
 * @param decimals - Decimals of the token on that chain.
 */
async function payWithToken(
  scene: Scene,
  method: string,
  asset: string,
  decimals: number,
): Promise<void> {
  const details = await detailsOf(scene, method, asset);
  expect(details).toMatchObject({ version: 2, method, asset });
  const units = BigInt(/uint256=([0-9]+)$/.exec(details.uri ?? '')?.[1] ?? '0');
  const [whole = '', fraction = ''] = details.amount.split('.');
  expect(BigInt(whole + fraction.padEnd(decimals, '0'))).toBe(units);
  const { txHash } = await payUri(scene, details);
  const proved = await scene.wallet.proveUntilDecided(details, { tx: txHash });
  expect(proved).toEqual({ status: 200, body: { version: 2, txId: txHash } });
  // The order pays the BOLT11; until then the payment stays pending.
  await expect
    .poll(async () => (await scene.wallet.status(details, 10)).body, { timeout: 60_000 })
    .toEqual({ version: 2, status: 'Completed' });
}

test('Function: handleShopProofV2 — a USDC payment on Arbitrum (6 decimals) is proved and completes', async ({
  request,
}) => {
  await payWithToken(await scanned(request, 'v2arb', 2_150), 'Arbitrum', 'USDC', 6);
});

test('a USDT payment on BinanceSmartChain (18 decimals) is proved and completes', async ({
  request,
}) => {
  await payWithToken(await scanned(request, 'v2bsc', 2_160), 'BinanceSmartChain', 'USDT', 18);
});

test('Function: newEvmProof — a user-operation hash proves the transfer of its bundle', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2op', 2_170);
  const details = await detailsOf(scene, 'Polygon', 'USDT');
  const { userOpHash, txHash } = await payUri(scene, details);
  const proved = await scene.wallet.proveUntilDecided(details, { userOp: userOpHash });
  expect(proved).toEqual({ status: 200, body: { version: 2, txId: txHash } });
});

test('Function: parseProofForm — a malformed hash and two proof kinds are INVALID_REQUEST', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2form', 2_180);
  const details = await detailsOf(scene, 'Polygon', 'USDT');
  const malformed = await scene.wallet.prove(details, { tx: '0x12' });
  expect(malformed.status).toBe(400);
  expect(malformed.body).toMatchObject({ code: 'INVALID_REQUEST', field: 'tx' });
  const both = await scene.wallet.prove(details, {
    tx: `0x${'1'.repeat(64)}`,
    userOp: `0x${'2'.repeat(64)}`,
  });
  expect(both.status).toBe(400);
  expect(both.body).toMatchObject({ code: 'INVALID_REQUEST', field: 'proof' });
});

test('Function: findRepeat — a repeated proof gets the recorded answer and is submitted once', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2again', 2_190);
  const details = await detailsOf(scene, 'Ethereum', 'USDT');
  const { txHash } = await payUri(scene, details);
  const first = await scene.wallet.proveUntilDecided(details, { tx: txHash });
  expect(first.status).toBe(200);
  expect(await scene.wallet.prove(details, { tx: txHash })).toEqual(first);
  const { orders } = await scene.control.state(scene.shop.username);
  expect(orders.filter((order) => order.sourceTxHash === txHash)).toHaveLength(1);
  const further = await scene.wallet.details(scene.request, 'Polygon', 'USDT');
  expect(further.status).toBe(404);
  expect(further.body).toMatchObject({ code: 'PAYMENT_NOT_PENDING' });
});

test('Function: bringForward — a proof that is confirming is PROOF_PENDING, then accepted', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2slow', 2_200);
  // Without the chain's event: the proof request is the first to submit.
  await scene.control.behave(scene.shop.username, { submit: 'fail-first', silent: true });
  const details = await detailsOf(scene, 'Polygon', 'USDC');
  const { txHash } = await payUri(scene, details);
  const first = await scene.wallet.prove(details, { tx: txHash });
  expect(first.status).toBe(503);
  expect(first.body).toMatchObject({ code: 'PROOF_PENDING', retryAfter: 5 });
  const proved = await scene.wallet.proveUntilDecided(details, { tx: txHash });
  expect(proved).toEqual({ status: 200, body: { version: 2, txId: txHash } });
});

test('Function: viewerShopSpark — a Spark payment is proved by its transfer ID and completes at once', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2spark', 2_210);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  expect(details.uri).toBe(`spark:${scene.sparkAddress}?amount=0.0000221`);
  const sent = await scene.control.sparkTransfer({
    sparkAddress: scene.sparkAddress,
    amountSats: 2_210,
  });
  expect(await scene.wallet.prove(details, { tx: sent.id })).toEqual({
    status: 200,
    body: { version: 2, txId: sent.id },
  });
  expect((await scene.wallet.status(details)).body).toEqual({ version: 2, status: 'Completed' });
});

test('Spark is not offered for a wallet the viewer has not read', async ({ request }) => {
  const shop = await verifiedShop(request, 'v2blind');
  await openPayerPayment(request, shop.username, 2_220);
  const wallet = new V2Wallet(walletHttp(request));
  const scan = (await wallet.scan(sticker(shop.username))).body as V2PayRequest;
  expect(scan.methods.find((row) => row.method === 'Spark')).toEqual({
    method: 'Spark',
    available: false,
    proofKinds: ['tx'],
    assets: [],
  });
  const answer = await wallet.details(scan, 'Spark', 'BTC');
  expect(answer.status).toBe(400);
  expect(answer.body).toMatchObject({ code: 'METHOD_UNAVAILABLE' });
});

test('Function: normalizedTransfer — a Spark transfer of the wrong amount is rejected, and new details follow', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2short', 2_230);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  const short = await scene.control.sparkTransfer({
    sparkAddress: scene.sparkAddress,
    amountSats: 2_229,
  });
  const refused = await scene.wallet.prove(details, { tx: short.id });
  expect(refused.status).toBe(400);
  expect(refused.body).toMatchObject({ code: 'PROOF_REJECTED' });
  const next = await detailsOf(scene, 'Spark', 'BTC');
  expect(next.quote).not.toBe(details.quote);
  expect((await scene.wallet.status(next)).body).toEqual({ version: 2, status: 'Pending' });
});

test('Function: paymentSeen — no details are handed out while a Spark transfer settles', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2seen', 2_240);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  const { sparkAddress } = scene;
  const sent = await scene.control.sparkTransfer({
    sparkAddress,
    amountSats: 2_240,
    status: SPARK_SETTLING,
  });
  const pending = await scene.wallet.prove(details, { tx: sent.id });
  expect(pending.status).toBe(503);
  expect(pending.body).toMatchObject({ code: 'PROOF_PENDING' });
  const held = await scene.wallet.details(scene.request, 'Polygon', 'USDT');
  expect(held.status).toBe(503);
  expect(held.body).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  await scene.control.setSparkStatus(sparkAddress, SPARK_FINAL);
  expect(await scene.wallet.prove(details, { tx: sent.id })).toEqual({
    status: 200,
    body: { version: 2, txId: sent.id },
  });
});

test('Function: shopSparkTransferSeen — the event of the wallet decides a reported transfer within seconds', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2event', 2_245);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  const { sparkAddress } = scene;
  const sent = await scene.control.sparkTransfer({
    sparkAddress,
    amountSats: 2_245,
    status: SPARK_SETTLING,
  });
  expect((await scene.wallet.prove(details, { tx: sent.id })).status).toBe(503);
  // The payer never asks again: the held status request gets the result.
  const held = scene.wallet.status(details, 25);
  const finalMs = Date.now();
  await scene.control.setSparkStatus(sparkAddress, SPARK_FINAL);
  expect((await held).body).toEqual({ version: 2, status: 'Completed' });
  expect(Date.now() - finalMs).toBeLessThan(5_000);
});

test('Function: rereadShopSparkProofs — a transfer no event told of is still decided', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2gone', 2_250);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  const { sparkAddress } = scene;
  const sent = await scene.control.sparkTransfer({
    sparkAddress,
    amountSats: 2_250,
    status: SPARK_SETTLING,
    silent: true,
  });
  expect((await scene.wallet.prove(details, { tx: sent.id })).status).toBe(503);
  await scene.control.setSparkStatus(sparkAddress, SPARK_FINAL);
  // The safety net reads it a minute after the report. A v2 request would have
  // the transfer compared itself, so the v1 status, which reads rows only, looks.
  await expect
    .poll(async () => (await paymentStatus(request, scene.payment)).paymentStatus, {
      timeout: 120_000,
      intervals: [1_000],
    })
    .toBe('paid');
  expect((await scene.wallet.status(details)).body).toEqual({ version: 2, status: 'Completed' });
});

test('Function: compareSettlingSpark — a returned transfer no event tells of lets the next payer in at once', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2back', 2_255);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  const { sparkAddress } = scene;
  const sent = await scene.control.sparkTransfer({
    sparkAddress,
    amountSats: 2_255,
    status: SPARK_SETTLING,
  });
  expect((await scene.wallet.prove(details, { tx: sent.id })).status).toBe(503);
  const held = await scene.wallet.details(scene.request, 'Polygon', 'USDT');
  expect(held.body).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE', retryAfter: 5 });
  await scene.control.setSparkStatus(sparkAddress, SPARK_RETURNED);
  const askedMs = Date.now();
  await detailsOf(scene, 'Polygon', 'USDT');
  expect(Date.now() - askedMs).toBeLessThan(5_000);
  expect((await scene.wallet.prove(details, { tx: sent.id })).body).toMatchObject({
    code: 'PROOF_REJECTED',
  });
});

test('Function: lockPaymentAndCharge — a Spark payment pays the open charge of the till', async ({
  request,
}) => {
  const control = new Control(request);
  const shop = await verifiedShop(request, 'v2till');
  const sparkAddress = encodeSparkAddress(shop.sparkPubkey);
  await control.sparkTransfer({ sparkAddress, amountSats: 1, stored: true });
  const headers = { authorization: `Bearer ${shop.token}` };
  const charged = await request.post('/pos', { headers, data: { amountSats: 2_260 } });
  expect(charged.status(), await charged.text()).toBe(201);
  const { charge } = (await charged.json()) as { charge: { id: string } };
  // The charge's payment is opened in the background; the scan waits for it.
  const wallet = new V2Wallet(walletHttp(request));
  const scan = await wallet.scan(sticker(shop.username), { timeout: '10' });
  expect(scan.status, JSON.stringify(scan.body)).toBe(200);
  const answer = await wallet.details(scan.body as V2PayRequest, 'Spark', 'BTC');
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  const sent = await control.sparkTransfer({ sparkAddress, amountSats: 2_260 });
  expect((await wallet.prove(answer.body as V2Details, { tx: sent.id })).status).toBe(200);
  const till = await request.get('/pos', { headers });
  expect(await till.json()).toMatchObject({ charge: { id: charge.id, status: 'paid' } });
});

test('Function: recordSecondReceipt — a BOLT11 paid after a Spark transfer leaves the payment paid once', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2both', 2_270);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  const sent = await scene.control.sparkTransfer({
    sparkAddress: scene.sparkAddress,
    amountSats: 2_270,
  });
  expect((await scene.wallet.prove(details, { tx: sent.id })).status).toBe(200);
  await payInvoice(scene, request);
  // The notice comes again; nothing changes.
  await payInvoice(scene, request);
  expect((await paymentStatus(request, scene.payment)).paymentStatus).toBe('paid');
  expect(await scene.wallet.prove(details, { tx: sent.id })).toEqual({
    status: 200,
    body: { version: 2, txId: sent.id },
  });
});

test('a Spark transfer after the BOLT11 was paid is rejected, also when it is asked again', async ({
  request,
}) => {
  const scene = await scanned(request, 'v2late', 2_280);
  const details = await detailsOf(scene, 'Spark', 'BTC');
  await payInvoice(scene, request);
  const sent = await scene.control.sparkTransfer({
    sparkAddress: scene.sparkAddress,
    amountSats: 2_280,
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const refused = await scene.wallet.prove(details, { tx: sent.id });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'PROOF_REJECTED' });
  }
  expect((await scene.wallet.status(details)).body).toEqual({ version: 2, status: 'Completed' });
});
