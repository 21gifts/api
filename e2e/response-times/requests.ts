/**
 * The requests of a measurement: every endpoint of the api at least once, with
 * what it needs to do its work. They run in this order, because a later one
 * reads or changes what an earlier one made; the ones that end something for
 * everybody come last.
 *
 * A new endpoint gets its request here.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { deflateSync, crc32 } from 'node:zlib';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  lnurlTransferFromMessage,
  lnurlTransferToMessage,
  recoveryMessage,
} from '../../src/lib/recovery-signature';
import { TestPasskey } from '../helpers/passkey';
import { FOND_USERNAME } from './stack';
import { at, list, text } from './answer';
import type { Answer, Input, Session } from './session';
import {
  CONTROL_URL,
  PUBLIC_BASE_URL,
  WEBAUTHN_ORIGIN,
  WEBHOOK_SECRET,
} from '../shop-payment/stand-ins/ports';

const DAY_MS = 86_400_000;
const HOST = new URL(PUBLIC_BASE_URL).host;
const ORIGIN = { origin: WEBAUTHN_ORIGIN };
const ZONE = { 'time-zone': 'UTC' };
/** See `shopKeyMustBeAdopted`. */
const ADOPTED_SHOP = '01234513-9ed1-4bf1-ac19-2cc59ba6ae3b';
const SHOP_TEXT = 'We sell fruit and vegetables from our own garden. #21GiftsShop';
const PLACE = {
  lat: 47.3769,
  lng: 8.5417,
  label: 'Green Corner',
  address: {
    street: 'Teststrasse',
    houseNumber: '21',
    postalCode: '8001',
    city: 'Zurich',
    country: 'CH',
  },
};

/** A key pair of a wallet. */
class Wallet {
  readonly #secret = secp256k1.utils.randomSecretKey();
  readonly pubkey = Buffer.from(secp256k1.getPublicKey(this.#secret)).toString('hex');

  sign(message: string, format: 'der' | 'compact'): string {
    const bytes = new TextEncoder().encode(message);
    const options = { prehash: true, lowS: true, format };
    return Buffer.from(secp256k1.sign(bytes, this.#secret, options)).toString('hex');
  }

  /** The signed question to the LNURL server which username this key holds. */
  lookup(): { signature: string; timestamp: number } {
    const timestamp = Math.floor(Date.now() / 1000);
    const message = `breez-lnurl:v2\nrecover\n${HOST}\n${this.pubkey}\n${timestamp}`;
    return { signature: this.sign(message, 'der'), timestamp };
  }
}

/** An account and what its owner holds. */
interface Member {
  id: string;
  username: string;
  viewKey: string;
  token: string;
  passkey: TestPasskey;
  wallet: Wallet;
}

/** A PNG of one colour. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const named = Buffer.concat([Buffer.from(type), data]);
    const ends = Buffer.alloc(8);
    ends.writeUInt32BE(data.length, 0);
    ends.writeUInt32BE(crc32(named), 4);
    return Buffer.concat([ends.subarray(0, 4), named, ends.subarray(4)]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8); // Eight bits per channel, RGB.
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const photo = (width: number, height: number): { contentType: string; data: string } => ({
  contentType: 'image/png',
  data: png(width, height).toString('base64'),
});

/** The start of a video file of each kind; the api reads no further. */
function video(kind: 'mp4' | 'webm' | 'mov'): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(1024);
  if (kind === 'webm') {
    bytes.set([0x1a, 0x45, 0xdf, 0xa3]);
    bytes.set(new TextEncoder().encode('webm'), 24);
  } else {
    bytes.set([0, 0, 0, 24]);
    bytes.set(new TextEncoder().encode(kind === 'mp4' ? 'ftypisom' : 'ftypqt  '), 4);
    bytes.set([0, 0, 1024 / 256 - 1, 256 - 24], 24);
    bytes.set(new TextEncoder().encode('mdat'), 28);
  }
  return bytes;
}

class Story {
  constructor(private readonly session: Session) {}

  readonly send = (endpoint: string, input?: Input): Promise<Answer> =>
    this.session.send(endpoint, input);

  get operator(): Session['operator'] {
    return this.session.operator;
  }

  /** An account with a passkey; with a wallet it can post and receive. */
  async member(username: string, role: string, { hasWallet = true } = {}): Promise<Member> {
    const { send, operator } = this;
    const made = await send('POST /debug/accounts', {
      as: operator.write,
      json: { accounts: [{ name: `Member ${username}`, username }] },
    });
    const row = list(made.json, 'accounts').find((one) => text(one, 'username') === username);
    const viewKey = text(row, 'viewKey');
    const passkey = new TestPasskey(WEBAUTHN_ORIGIN);
    const begun = await send('POST /auth/passkey/register/begin', { json: { viewKey } });
    const finished = await send('POST /auth/passkey/register/finish', {
      headers: ORIGIN,
      json: {
        challengeId: text(begun.json, 'challengeId'),
        credential: passkey.attest(text(begun.json, 'options', 'challenge')),
      },
    });
    const token = text(finished.json, 'token');
    const id = text(finished.json, 'account', 'id');
    const wallet = new Wallet();
    if (hasWallet) {
      await send('PUT /me/wallet', { as: token, json: { sparkPubkey: wallet.pubkey } });
      await send('POST /lnurlpay/:pubkey', {
        params: { pubkey: wallet.pubkey },
        json: { username, ...wallet.lookup() },
      });
    }
    await send('POST /me/rules-agreement', { as: token });
    await send('PATCH /debug/accounts/:id', {
      as: operator.admin,
      params: { id },
      json: { role },
    });
    return { id, username, viewKey, token, passkey, wallet };
  }

  /** Changes the database where no request can. */
  get sql(): Session['sql'] {
    return this.session.sql;
  }

  /** Pays an invoice of the api: the operator settles it with a note. */
  async settle(pr: string): Promise<void> {
    const listed = await this.send('GET /debug/invoices', { as: this.operator.read });
    const row = list(listed.json, 'invoices').find((one) => text(one, 'pr') === pr);
    const paymentHash = text(row, 'paymentHash');
    await this.send('POST /debug/invoices/settle', {
      as: this.operator.admin,
      json: { paymentHash, note: 'Measurement of the response times' },
    });
  }
}

/**
 * Send every request.
 *
 * @param session - The measurement the requests belong to.
 */
export async function sendAll(session: Session): Promise<void> {
  const story = new Story(session);
  const { send, operator } = story;

  // Without an account.
  for (const endpoint of [
    'GET /healthz',
    'GET /info',
    'GET /favicon.ico',
    'GET /favicon.svg',
    'GET /apple-touch-icon.png',
    'GET /translate',
  ]) {
    await send(endpoint);
  }
  await send('POST /diagnostics', { json: { event: 'client.measurement' } });

  // The people: from the owner of the platform to someone who only signed up.
  const platform = await story.member('platform', 'founder');
  await send('PATCH /debug/accounts/:id', {
    as: operator.admin,
    params: { id: platform.id },
    json: { platform: true },
  });
  const founder = await story.member('founder', 'founder');
  const initiator = await story.member('initiator', 'initiator');
  const moderator = await story.member('moderator', 'moderator');
  const shop = await story.member('shop', 'verified');
  const author = await story.member('author', 'verified');
  const giver = await story.member('giver', 'verified');
  const applicant = await story.member('applicant', 'verified');
  const candidate = await story.member('candidate', 'verified');
  const newcomer = await story.member('newcomer', 'basis');
  const fond = await story.member(FOND_USERNAME, 'fond');
  const lost = await story.member('lost', 'verified');
  const beginner = await story.member('beginner', 'basis', { hasWallet: false });

  await signIn(story, author, beginner);
  await settings(story, author, beginner);
  const posts = await forum(story, { moderator, shop, author, giver });
  await payments(story, { shop, author, giver, moderator, fond, posts });
  await reads(story, { author, giver, moderator, shop, posts });
  await conversations(story, { author, giver, moderator, posts });
  await trust(story, { founder, moderator, candidate, newcomer, author, initiator });
  await funding(story, { initiator, moderator, applicant, author, giver, fond });
  await recovery(story, { lost, author, giver });
  await operate(story, { author, giver, moderator, newcomer, posts });

  // Ends every session, so it is the last one.
  await send('DELETE /debug/sessions', { as: operator.admin });
}

async function signIn(story: Story, author: Member, beginner: Member): Promise<void> {
  const { send, sql } = story;
  const begun = await send('POST /auth/passkey/authenticate/begin');
  await send('POST /auth/passkey/authenticate/finish', {
    headers: ORIGIN,
    json: {
      challengeId: text(begun.json, 'challengeId'),
      credential: author.passkey.assert(text(begun.json, 'options', 'challenge')),
    },
  });
  // An account from before every passkey carried a recovery phrase.
  await sql`UPDATE account SET wallet_required = false WHERE id = ${beginner.id}`;
  await send('POST /me/passkey-renew/report', {
    as: beginner.token,
    json: {
      stage: 'ceremony',
      outcome: 'failed',
      errorName: 'Error',
      errorCode: null,
      httpStatus: null,
      message: 'seed failed',
    },
  });
  await send('POST /debug/passkey-renew/reopen', {
    as: story.operator.write,
    json: { accountId: beginner.id },
  });
  await send('POST /me/passkey-renew/ack', { as: beginner.token });
  const seed = await send('POST /auth/passkey/seed/begin', { as: beginner.token });
  await send('POST /auth/passkey/seed/finish', {
    as: beginner.token,
    headers: ORIGIN,
    json: {
      challengeId: text(seed.json, 'challengeId'),
      credential: new TestPasskey(WEBAUTHN_ORIGIN).attest(text(seed.json, 'options', 'challenge')),
    },
  });
  // Both refuse on purpose: a passkey is only replaced by a recovery.
  await send('POST /auth/passkey/replace/begin', { as: author.token });
  await send('POST /auth/passkey/replace/finish', { as: author.token });
}

async function settings(story: Story, author: Member, beginner: Member): Promise<void> {
  const { send } = story;
  const as = author.token;
  await send('GET /me', { as });
  await send('POST /me/name', { as, json: { name: 'Ada Author' } });
  await send('POST /me/username', { as: beginner.token, json: { username: 'beginner2' } });
  await send('POST /me/setup/skip', { as: beginner.token, json: { step: 'name' } });
  await send('POST /me/location', { as, json: { location: 'Zurich' } });
  await send('POST /me/locale', { as, json: { locale: 'en' } });
  await send('POST /me/fiat', { as, json: { fiat: 'CHF' } });
  await send('POST /me/amount-unit', { as, json: { unit: 'fiat' } });
  await send('POST /me/heart-sats', { as, json: { sats: 21 } });
  await send('POST /me/heart-notifications', { as, json: { enabled: true } });
  await send('POST /me/notification-level', { as, json: { level: 'all' } });
  await send('POST /me/forum-laws-dismissed', { as });
  await send('POST /me/wallet-intro-seen', { as });
  await send('POST /me/wallet-backup-seen', { as });
  await send('PUT /me/about', {
    as,
    json: { text: 'I grow fruit and I write about it.', photo: photo(640, 480) },
  });
  await send('GET /me/about/photo', { as });
  const picture = await send('PUT /pictures/me', { as, json: { photo: photo(400, 400) } });
  const mine = await send('GET /pictures/me', { as });
  await send('GET /pictures/:file', {
    params: { file: fileOf(mine, picture, `${author.id}.png`) },
  });
  const banner = await send('PUT /banners/me', { as, json: { photo: photo(900, 300) } });
  const wide = await send('GET /banners/me', { as });
  await send('GET /banners/:file', { params: { file: fileOf(wide, banner, `${author.id}.png`) } });
  await send('GET /push/vapid-public', { as });
  const endpoint = 'https://push.example.com/one';
  const keys = {
    p256dh: Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), false)).toString(
      'base64url',
    ),
    auth: randomBytes(16).toString('base64url'),
  };
  await send('POST /me/push-subscriptions', { as, json: { endpoint, keys } });
  await send('POST /me/events', {
    as,
    json: {
      events: [{ name: 'screen_view', at: new Date().toISOString(), path: '/forum', props: {} }],
    },
  });
  const made = await send('POST /habits', {
    as,
    headers: ZONE,
    json: { action: 'add', name: 'Walk', cadence: 'daily' },
  });
  await send('POST /habits', {
    as,
    json: { action: 'comment', habitId: text(made.json, 'id'), text: 'Well done' },
  });
  await send('GET /habits', { as });
  await send('POST /contact', { as, json: { text: 'Hello, I have a question.' } });
}

/** Name of the image an answer links to. */
function fileOf(...answers: Array<Answer | string>): string {
  for (const answer of answers) {
    const found = /\/(?:pictures|banners)\/([\w.-]+\.\w+)/.exec(JSON.stringify(answer));
    if (found?.[1] !== undefined) {
      return found[1];
    }
  }
  return String(answers.at(-1));
}

/** Ids of the notes the later requests need. */
interface Posts {
  shop: string;
  note: string;
  reply: string;
  credit: string;
  hidden: string;
  videos: Record<'mp4' | 'webm' | 'mov', string>;
}

async function forum(
  story: Story,
  people: Record<'moderator' | 'shop' | 'author' | 'giver', Member>,
): Promise<Posts> {
  const { send } = story;
  const { moderator, shop, author, giver } = people;
  const post = async (member: Member, content: Input): Promise<string> => {
    // An account may post once per second.
    await Bun.sleep(1000);
    return text((await send('POST /messages', { as: member.token, ...content })).json, 'id');
  };
  const note = await post(author, {
    json: {
      text: `Three pictures of my garden for @${giver.username}`,
      photos: [photo(640, 480), photo(800, 600), photo(320, 240)],
    },
  });
  const reply = await post(giver, { json: { text: 'Beautiful!', inReplyTo: note } });
  const shopNote = await post(shop, {
    json: {
      text: SHOP_TEXT,
      place: PLACE,
      photos: [photo(640, 480)],
      shopUsername: shop.username,
    },
  });
  const credit = await post(author, {
    json: {
      text: 'I need a new spade.',
      goalCurrency: 'USD',
      goalAmount: '1.00',
      goalRepayable: true,
      goalTermDays: 10,
    },
  });
  const hidden = await post(giver, { json: { text: 'This one gets hidden.' } });
  const videos = { mp4: '', webm: '', mov: '' };
  for (const kind of ['mp4', 'webm', 'mov'] as const) {
    const form = new FormData();
    form.set('text', `A film as ${kind}`);
    form.set('video', new File([video(kind)], `film.${kind}`));
    videos[kind] = await post(author, { body: form });
    await send(`GET /messages/:id/video.${kind}`, { params: { id: videos[kind] } });
  }

  const staff = { as: moderator.token, params: { id: shopNote } };
  await send('PATCH /messages/:id/place', { ...staff, json: { place: PLACE } });
  await send('PATCH /messages/:id/shop-account', { ...staff, json: { username: shop.username } });
  await send('PATCH /messages/:id/text', { ...staff, json: { text: `${SHOP_TEXT} And honey.` } });
  await send('PATCH /messages/:id/photos', {
    ...staff,
    json: { photos: [photo(640, 480), photo(320, 240)] },
  });
  await send('GET /messages/:id/edits', staff);
  await send('DELETE /messages/:id', { as: moderator.token, params: { id: hidden } });
  await send('GET /messages/hidden', { as: moderator.token });
  await send('POST /messages/:id/translate', { params: { id: note }, json: { target: 'de' } });
  // A worker signs the notes; only a signed one can be paid.
  for (let tries = 40; tries > 0; tries -= 1) {
    const signed = await send('GET /messages/:id', { as: giver.token, params: { id: credit } });
    if (at(signed.json, 'payable') === true) {
      break;
    }
    await Bun.sleep(250);
  }
  await send('GET /messages/compose-target', { as: author.token });
  return { shop: shopNote, note, reply, credit, hidden, videos };
}

async function payments(
  story: Story,
  people: Record<'shop' | 'author' | 'giver' | 'moderator' | 'fond', Member> & { posts: Posts },
): Promise<void> {
  const { send } = story;
  const { shop, author, giver, posts } = people;
  const { username } = shop;
  await send('GET /fx/spot');

  // A gift, a heart and a credit that is paid back.
  const gift = await send('POST /messages/:id/invoice', {
    as: giver.token,
    params: { id: posts.note },
    json: { sats: 21 },
  });
  await story.settle(text(gift.json, 'pr'));
  const inspected = await send('GET /debug/invoices', { as: story.operator.read });
  await send('POST /me/wallet/hearts', {
    as: giver.token,
    json: { hashes: [text(inspected.json, 'invoices', 0, 'paymentHash') || '0'.repeat(64)] },
  });
  // A member may ask for one invoice per second.
  await Bun.sleep(1000);
  const loan = await send('POST /messages/:id/invoice', {
    as: giver.token,
    params: { id: posts.credit },
    json: { sats: 500, amountUsd: '0.50' },
  });
  await story.settle(text(loan.json, 'pr'));
  const own = { as: author.token, params: { id: posts.credit } };
  await send('GET /messages/:id/repayment', own);
  await send('POST /messages/:id/repayment/close', own);
  await send('POST /messages/:id/repayment', { ...own, json: { amount: '0.10' } });
  await send('POST /messages/:id/repayment/due', own);
  await send('GET /loans/open');
  await send('GET /me/loans', { as: author.token });

  // The wallet of a member.
  await send('POST /me/wallet/report', {
    as: author.token,
    json: {
      balanceSats: 521,
      syncedAt: new Date().toISOString(),
      payments: [
        {
          id: 'payment-1',
          direction: 'in',
          status: 'completed',
          amountSats: 21,
          feeSats: 0,
          timestamp: new Date(Date.now() - 1000).toISOString(),
          method: 'spark',
        },
      ],
    },
  });
  await send('POST /me/wallet/counterparties', {
    as: author.token,
    json: { payments: [{ id: 'payment-1', direction: 'in' }] },
  });
  await send('GET /wallets/stats');
  await send('GET /wallets/usage');

  // The till of a shop, paid over Lightning or with a stablecoin.
  const charged = await send('POST /pos', { as: shop.token, json: { amountSats: 2100 } });
  const id = text(charged.json, 'charge', 'id') || text(charged.json, 'id');
  await send('GET /pos', { as: shop.token });
  await send('GET /pay/:username', { params: { username } });
  await send('GET /pay/charges/:id', { params: { id } });
  await send('GET /pay/:username/charges/:id', { params: { username, id } });
  await send('POST /pay/:username/invoice', { params: { username }, json: { amountSats: 2100 } });
  await send('DELETE /pos', { as: shop.token });
  const opened = await send('POST /pay/:username/payment', {
    params: { username },
    json: { amountSats: 50_000 },
  });
  await send('GET /lnurlp/wait/:payment', { params: { payment: text(opened.json, 'payment') } });
  await send('GET /lnurlp/events/:username', {
    params: { username },
    query: `payment=${text(opened.json, 'payment')}`,
    stream: true,
  });
  await proof(story, username);

  const invoice = await send('GET /lnurlp/:username/invoice', {
    params: { username: author.username },
    query: 'amount=21000',
  });
  await send('GET /verify/:paymentHash', {
    params: { paymentHash: text(invoice.json, 'verify').split('/').at(-1) ?? '' },
  });
  await send('GET /lnurlpay/:pubkey/metadata', { params: { pubkey: author.wallet.pubkey } });
  await send('POST /lnurlpay/:pubkey/recover', {
    params: { pubkey: author.wallet.pubkey },
    json: author.wallet.lookup(),
  });
  const address = `${author.username}@${HOST}`;
  await send('GET /lightning-address', { query: `address=${encodeURIComponent(address)}` });
  await send('POST /lnurl/pay-request', { as: giver.token, json: { target: address } });
  await send('POST /lnurl/invoice', {
    as: giver.token,
    json: { target: address, amountMsat: 21_000 },
  });
  const hook = JSON.stringify({
    template: 'spark_payment_received',
    data: {
      payment_hash: randomBytes(32).toString('hex'),
      user_pubkey: author.wallet.pubkey,
      invoice: 'lnbc210n1',
      preimage: randomBytes(32).toString('hex'),
      amount_sat: 21,
      lightning_address: null,
      sender_comment: null,
      timestamp: Date.now(),
      nostr_zap_request: null,
    },
  });
  await send('POST /webhooks/lnurl', {
    headers: {
      'content-type': 'application/json',
      'x-breez-signature': createHmac('sha256', WEBHOOK_SECRET).update(hook).digest('hex'),
    },
    body: hook,
  });
  await send('GET /gifts', { query: `day=${new Date().toISOString().slice(0, 10)}` });
  await send('GET /gifts/stats');
}

/** Pays the open amount of a shop with a stablecoin of the chain stand-in and proves it. */
async function proof(story: Story, username: string): Promise<void> {
  const { send } = story;
  // No event tells of the transfers, so the proof request itself verifies and
  // submits them: with an event the api is already at it, and the request only
  // answers 503 until that is done.
  await fetch(`${CONTROL_URL}/__control/shops/${username}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ silent: true }),
  });
  let offered = await send('GET /.well-known/lnurlp/:username', { params: { username } });
  for (let tries = 20; tries > 0 && !hasStablecoin(offered); tries -= 1) {
    await Bun.sleep(250);
    offered = await send('GET /.well-known/lnurlp/:username', { params: { username } });
  }
  const quote = text(offered.json, 'quote', 'id');
  const asked = `quote=${quote}&method=Arbitrum&asset=USDT`;
  const detail = await send('GET /lnurlp/cb/:username', { params: { username }, query: asked });

  // The same payment for a wallet that speaks OpenCryptoPay v2.
  const scan = await send('GET /.well-known/lnurlp/:username', {
    params: { username },
    query: 'version=2',
  });
  const chosen = 'method=Arbitrum&asset=USDC';
  const details = await send('GET /lnurlp/cb/:username', {
    params: { username },
    query: `version=2&quote=${text(scan.json, 'quote', 'id')}&${chosen}`,
  });
  await send('GET /lnurlp/status/:payment', {
    params: { payment: text(scan.json, 'quote', 'payment') },
  });

  await send('GET /lnurlp/tx/:username', {
    params: { username },
    query: `${asked}&tx=${await transferTo(text(detail.json, 'uri'))}`,
  });
  await send('GET /lnurlp/tx/:username', {
    params: { username },
    query: `quote=${text(details.json, 'quote')}&${chosen}&tx=${await transferTo(text(details.json, 'uri'))}`,
  });
}

/** Pays an EIP-681 URI on the chain stand-in and answers the transaction hash. */
async function transferTo(uri: string): Promise<string> {
  const found = /^ethereum:(0x\w{40})@(\d+)\/transfer\?address=(0x\w{40})&uint256=(\d+)/.exec(uri);
  const [, token = '', chainId = '42161', to = '', amount = '0'] = found ?? [];
  const paid = await fetch(`${CONTROL_URL}/__control/transfer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: Number(chainId), token, to, amount, detect: 'none' }),
  });
  const { txHash } = (paid.ok ? await paid.json() : {}) as { txHash?: string };
  return txHash ?? '';
}

const hasStablecoin = (offered: Answer): boolean =>
  JSON.stringify(list(offered.json, 'transferAmounts')).includes('USDT');

async function reads(
  story: Story,
  people: Record<'author' | 'giver' | 'moderator' | 'shop', Member> & { posts: Posts },
): Promise<void> {
  const { send, operator } = story;
  const { author, giver, posts } = people;
  const as = giver.token;
  await send('GET /messages', { as });
  await send('GET /messages/stats', { as });
  await send('GET /messages/places', { as });
  await send('GET /messages/shops/public');
  const id = posts.note;
  await send('GET /messages/:id', { as, params: { id } });
  await send('GET /messages/:id/replies', { as, params: { id } });
  for (const file of ['photo', 'photo.png', 'photo.jpg', 'photo.jpeg', 'photo.webp']) {
    await send(`GET /messages/:id/${file}`, { params: { id } });
  }
  await send('GET /messages/:id/photo/:file', { params: { id, file: '1.png' } });
  await send('GET /mentions', { as, query: 'q=au' });
  await send('GET /accounts/by-username/:username', {
    as,
    params: { username: author.username },
  });
  await send('GET /links/:code', { params: { code: id.slice(0, 8) } });

  const shops = await send('GET /shops');
  await send('GET /shops/:npub', { params: { npub: text(shops.json, 'shops', 0, 'npub') } });
  await send('GET /shops/activity', { as });
  await send('GET /shops/activity/shops', { as: people.moderator.token });
  await send('GET /.well-known/nostr.json');

  await send('GET /me/activity', { as: author.token });
  for (const part of ['', '/activity', '/credits', '/posts', '/replies', '/shops']) {
    await send(`GET /members/:accountId${part}`, { as, params: { accountId: author.id } });
    await send(`GET /view/:viewKey${part}`, { params: { viewKey: author.viewKey } });
  }
  await send('GET /view/:viewKey/about/photo', { params: { viewKey: author.viewKey } });

  const listed = await send('GET /notifications', { as: author.token });
  const first = text(listed.json, 'notifications', 0, 'id');
  await send('POST /notifications/:id/read', { as: author.token, params: { id: first } });
  await send('POST /notifications/read-visible', {
    as: author.token,
    json: { messageId: posts.reply },
  });
  await send('POST /notifications/read-by-message', {
    as: author.token,
    json: { messageId: id },
  });
  await send('POST /notifications/read-all', { as: author.token });

  await external(story, as, id);
  await send('GET /debug/zap-ingests', { as: operator.read });
}

/** What a stranger posted from outside, which only a relay brings into the database. */
async function external(story: Story, as: string, parentId: string): Promise<void> {
  const { send, sql } = story;
  const id = randomUUID();
  const pubkey = randomBytes(32).toString('hex');
  await sql`INSERT INTO nostr_zapper (pubkey, receipt_event_id, created_at)
    VALUES (${pubkey}, ${randomBytes(32).toString('hex')}, now())`;
  await sql`INSERT INTO message (id, name, text, created_at, author_pubkey, event_id, parent_id)
    VALUES (${id}, 'Stranger', 'Hello from outside', now(), ${pubkey},
      ${randomBytes(32).toString('hex')}, ${parentId})`;
  await send('GET /messages/:id/external-profile', { as, params: { id } });
  for (const part of ['posts', 'replies', 'shops', 'credits']) {
    await send(`GET /messages/:id/external-${part}`, { as, params: { id } });
  }
}

async function conversations(
  story: Story,
  people: Record<'author' | 'giver' | 'moderator', Member> & { posts: Posts },
): Promise<void> {
  const { send } = story;
  const { author, giver, moderator, posts } = people;
  const as = giver.token;
  const opened = await send('POST /conversations', { as, json: { forumMessageId: posts.note } });
  const params = { id: text(opened.json, 'id') || text(opened.json, 'conversation', 'id') };
  const sent = await send('POST /conversations/:id', {
    as,
    params,
    json: { text: 'How are you?', photos: [photo(640, 480), photo(320, 240)] },
  });
  const messageId = text(sent.json, 'id') || text(sent.json, 'message', 'id');
  await send('GET /conversations', { as });
  await send('GET /conversations/:id', { as, params });
  await send('POST /conversations/:id/read', { as: author.token, params });
  await send('GET /conversations/:id/messages/:messageId/photo', {
    as,
    params: { ...params, messageId },
  });
  await send('GET /conversations/:id/messages/:messageId/photo/:file', {
    as,
    params: { ...params, messageId, file: '1.png' },
  });
  await send('POST /conversations/:id/messages/:messageId/translate', {
    as,
    params: { ...params, messageId },
    json: { target: 'de' },
  });
  await send('POST /conversations/:id/invoice', { as, params, json: { sats: 21 } });
  await send('GET /conversations/moderator-group', { as: moderator.token });
}

async function trust(
  story: Story,
  people: Record<
    'founder' | 'moderator' | 'candidate' | 'newcomer' | 'author' | 'initiator',
    Member
  >,
): Promise<void> {
  const { send, operator } = story;
  const { founder, moderator, candidate, newcomer, author, initiator } = people;
  const json = { accountId: candidate.id };
  await send('POST /trust/verify', {
    as: moderator.token,
    json: { accountId: newcomer.id, confirmedName: `Member ${newcomer.username}` },
  });
  await send('POST /trust/propose-moderator', { as: moderator.token, json });
  await send('GET /trust/proposals', { as: moderator.token });
  await send('POST /trust/reject-moderator', { as: initiator.token, json });
  await send('POST /trust/propose-moderator', { as: moderator.token, json });
  await send('POST /trust/confirm-moderator', { as: initiator.token, json });
  await send('POST /trust/appoint-moderator', {
    as: founder.token,
    json: { accountId: newcomer.id },
  });
  await send('GET /trust-chain', { as: author.token });
  const edge = { subjectId: author.id, kind: 'verify' };
  await send('POST /debug/trust-edges', {
    as: operator.write,
    json: { ...edge, actorId: moderator.id },
  });
  await send('GET /debug/trust-edges', { as: operator.read });
  await send('DELETE /debug/trust-edges', { as: operator.write, json: edge });
}

async function funding(
  story: Story,
  people: Record<'initiator' | 'moderator' | 'applicant' | 'author' | 'giver' | 'fond', Member>,
): Promise<void> {
  const { send, operator } = story;
  const { initiator, moderator, applicant, author, giver, fond } = people;
  const recipient = { username: applicant.username, amountUsd: 1 };
  const stipend = { username: moderator.username, amountUsd: 1 };
  const roster = '/funding/daily-roster';
  const as = initiator.token;
  await send(`GET ${roster}`, { as });
  await send(`POST ${roster}/comment`, { as, json: { comment: 'Thank you' } });
  await send(`POST ${roster}/payments`, { as, json: { enabled: true } });
  await send(`POST ${roster}/recipients`, { as, json: recipient });
  await send(`POST ${roster}/recipients/update`, { as, json: { ...recipient, amountUsd: 2 } });
  await send(`POST ${roster}/moderators`, { as, json: stipend });
  await send(`POST ${roster}/moderators/update`, { as, json: { ...stipend, amountUsd: 2 } });
  await send(`POST ${roster}/moderators/payments`, { as, json: { enabled: true } });
  await send(`GET ${roster}/links`, { as: operator.read });

  // Everyone who applies needs a profile with a picture and a place.
  const people3 = [applicant, author, giver];
  for (const member of people3) {
    await send('PUT /me/about', {
      as: member.token,
      json: { text: 'I would like to take part in this.', photo: photo(640, 480) },
    });
    await send('POST /me/location', { as: member.token, json: { location: 'Zurich' } });
    await send('POST /funding/apply', { as: member.token });
  }
  const staff = { as: moderator.token };
  await send('GET /funding/applications', staff);
  await send('GET /funding/applications/:accountId', {
    ...staff,
    params: { accountId: applicant.id },
  });
  await send('POST /funding/trial', { ...staff, json: { accountId: author.id } });
  await send('POST /funding/reject', { ...staff, json: { accountId: giver.id } });
  await send('PUT /me/recovery-share', {
    as: applicant.token,
    json: {
      sparkPubkey: applicant.wallet.pubkey,
      share: Array.from({ length: 20 }, () => 'academic').join(' '),
    },
  });
  // The Fond pays only a member who wrote in the forum.
  await send('POST /messages', { as: applicant.token, json: { text: 'Hello from Zurich.' } });
  await send('POST /funding/admit', { ...staff, json: { accountId: applicant.id } });
  await send('POST /funding/withdraw', { as: author.token });
  await send('GET /funding/withdrawals', { as: operator.read });
  await send('GET /funding/goal', { as: author.token });
  await send('GET /funding/places');
  await send('GET /funding/payout-days', staff);

  await send('GET /debug/welcome-sweep', { as: operator.read });
  await send('PUT /debug/welcome-sweep', { as: operator.write, json: { enabled: false } });
  const now = Date.now();
  await send('POST /debug/spend-ping', {
    as: operator.write,
    json: {
      from: new Date(now - DAY_MS).toISOString(),
      to: new Date(now).toISOString(),
      dryRun: true,
    },
  });
  await send('PUT /fond/deposit-address', {
    as: fond.token,
    json: { address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' },
  });
  await send('GET /fond/health');
  await send('GET /fond/summary');
  await send('GET /fond/payments');
  await send('GET /fond/payments/events', { stream: true });
  const payouts = await send('GET /fond/payouts', { as: fond.token });
  // The first payout whose receiver may still have it.
  for (const payout of list(payouts.json, 'payouts')) {
    const { status } = await send('POST /fond/payouts/:id/invoice', {
      as: fond.token,
      params: { id: text(payout, 'id') },
    });
    if (status === 200) {
      break;
    }
  }
  await send(`POST ${roster}/recipients/delete`, {
    as,
    json: { username: applicant.username },
  });
  await send(`POST ${roster}/moderators/delete`, {
    as,
    json: { username: moderator.username },
  });
}

/** Shares held for others, and a member who comes back with a new passkey and a new wallet. */
async function recovery(
  story: Story,
  people: Record<'lost' | 'author' | 'giver', Member>,
): Promise<void> {
  const { send, operator } = story;
  const { lost, author, giver } = people;
  const id = randomBytes(16).toString('hex');
  const held = { as: giver.token, params: { id } };
  const ciphertext = Buffer.concat([Buffer.from([1]), randomBytes(100)]).toString('base64url');
  await send('PUT /me/held-shares/:id', { ...held, json: { ciphertext } });
  await send('PUT /me/held-shares/:id/owner', { ...held, json: { ownerAccountId: author.id } });
  await send('GET /me/held-shares', { as: giver.token });
  await send('GET /debug/accounts/:id/held-shares', {
    as: operator.read,
    params: { id: giver.id },
  });
  await send('DELETE /me/held-shares/:id', held);

  const old = lost.wallet;
  const next = new Wallet();
  const begun = await send('POST /auth/passkey/recovery/begin', {
    json: { sparkPubkey: old.pubkey, lookup: old.lookup() },
  });
  const passkey = new TestPasskey(WEBAUTHN_ORIGIN);
  const challenge = text(begun.json, 'options', 'challenge');
  const message = recoveryMessage({
    accountId: lost.id,
    challenge,
    credentialId: passkey.id,
    newSparkPubkey: next.pubkey,
  });
  await send('POST /auth/passkey/recovery/finish', {
    headers: ORIGIN,
    json: {
      challengeId: text(begun.json, 'challengeId'),
      credential: passkey.attest(challenge),
      newSparkPubkey: next.pubkey,
      signature: { pubkey: old.pubkey, signature: old.sign(message, 'compact') },
    },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const { username } = lost;
  const description = `Pay to ${username}@${HOST}`;
  await send('POST /lnurlpay/:pubkey/transfer', {
    params: { pubkey: next.pubkey },
    json: {
      username,
      description,
      from_pubkey: old.pubkey,
      from_signature: old.sign(
        lnurlTransferFromMessage(HOST, username, old.pubkey, next.pubkey, timestamp),
        'der',
      ),
      to_signature: next.sign(
        lnurlTransferToMessage(HOST, username, old.pubkey, next.pubkey, description, timestamp),
        'der',
      ),
      timestamp,
    },
  });
  const signing = await send('POST /auth/passkey/authenticate/begin');
  const back = await send('POST /auth/passkey/authenticate/finish', {
    headers: ORIGIN,
    json: {
      challengeId: text(signing.json, 'challengeId'),
      credential: passkey.assert(text(signing.json, 'options', 'challenge')),
    },
  });
  const as = text(back.json, 'token');
  await send('GET /me/previous-wallets', { as });
  await send('DELETE /me/previous-wallets/:sparkPubkey', {
    as,
    params: { sparkPubkey: old.pubkey },
  });
}

async function operate(
  story: Story,
  people: Record<'author' | 'giver' | 'moderator' | 'newcomer', Member> & { posts: Posts },
): Promise<void> {
  const { send, operator, sql } = story;
  const { author, giver, posts } = people;
  const read = { as: operator.read };
  const write = { as: operator.write };
  const account = { id: author.id };
  await send('GET /debug/accounts', read);
  await send('GET /debug/accounts/:id', { ...read, params: account });
  await send('GET /debug/accounts/:id/wallet', { ...read, params: account });
  await send('POST /debug/accounts/:id/session', { as: operator.admin, params: account });
  await send('GET /debug/api-log', read);
  await send('GET /debug/contacts', read);
  await send('GET /debug/db', read);
  await send('GET /debug/diagnostics', read);
  await send('GET /debug/dump', read);
  await send('GET /debug/dump/:table', { ...read, params: { table: 'account' } });
  await send('GET /debug/external-pubkeys', read);
  await send('GET /debug/messages', read);
  await send('GET /debug/messages/:id', { ...read, params: { id: posts.note } });
  await send('GET /debug/messages/:id/photo', { ...read, params: { id: posts.note } });
  await send('GET /debug/messages/:id/photo/:file', {
    ...read,
    params: { id: posts.note, file: '1.png' },
  });
  await send('POST /debug/messages/:id/restore', { ...write, params: { id: posts.hidden } });
  await send('PUT /debug/messages/:id/video', {
    ...write,
    params: { id: posts.videos.mp4 },
    body: video('mp4'),
  });
  await send('POST /debug/shop-notes', {
    ...write,
    json: { text: SHOP_TEXT, shopUsername: giver.username, authorId: author.id },
  });
  // One of the notes whose key was made before the api kept them.
  await sql`INSERT INTO message (id, account_id, name, text, created_at, shop_account_id)
    VALUES (${ADOPTED_SHOP}, ${author.id}, 'Ada Author', ${SHOP_TEXT}, now(), ${giver.id})`;
  await send('POST /debug/shop-keys', {
    as: operator.admin,
    json: { messageId: ADOPTED_SHOP, secret: randomBytes(32).toString('hex') },
  });
  await sql`UPDATE shop_proof SET result = 'stuck', provider_order = NULL, resolved_at = now()`;
  const [stuck] = await sql`SELECT id FROM shop_proof LIMIT 1`;
  await send('POST /debug/shop-proofs/:id/retry', {
    ...write,
    params: { id: stuck?.id ?? randomUUID() },
  });
  await send('POST /debug/push-ping', { ...write, json: { accountId: author.id } });
  const broadcast = await send('POST /debug/push-broadcast', {
    as: operator.admin,
    json: { title: 'News', body: 'There is something new.' },
  });
  await send('GET /debug/push-broadcast/:id', {
    ...read,
    params: { id: text(broadcast.json, 'id') || randomUUID() },
  });
  await send('DELETE /me/push-subscriptions', {
    as: author.token,
    json: { endpoint: 'https://push.example.com/one' },
  });
  await send('POST /debug/logins/allowlist', { ...write, json: { accountId: author.id } });
  await send('GET /debug/logins', read);
  await send('DELETE /debug/logins/allowlist/:accountId', {
    ...write,
    params: { accountId: author.id },
  });
  await send('PUT /debug/logins', { ...write, json: { open: true } });

  const twin = await story.member('twin', 'basis', { hasWallet: false });
  await send('POST /debug/accounts/merge', {
    as: operator.admin,
    json: { from: twin.id, into: author.id },
  });
}
