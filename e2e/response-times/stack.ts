/**
 * The stack one measurement of response times runs against: the api as it
 * boots in production (`bun src/index.ts` with Postgres), without the relay
 * publisher, the map push and free in-app payments, and the stand-ins of the
 * shop payments in place of every other service.
 * `scripts/response-times/measure.mjs` starts it in a container whose network
 * has no way out, so no request can reach a real service.
 */
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SQL } from 'bun';
import webpush from 'web-push';
import { E2E_SIGNING_NAMESPACE, e2eOperatorKeys } from '../helpers/operator-keys';
import {
  API_PORT,
  API_URL,
  CONTROL_URL,
  HOST,
  LNURL_PORT,
  ORCHESTRA_API_KEY,
  ORCHESTRA_PORT,
  PUBLIC_BASE_URL,
  REFUND_ADDRESS,
  RPC_PORTS,
  WEBAUTHN_ORIGIN,
  WEBHOOK_SECRET,
} from '../shop-payment/stand-ins/ports';
import { selfSignedPair } from '../shop-payment/stand-ins/tls';

const START_TIMEOUT_MS = 60_000;
/** Answers what the api asks of the translation and the exchange-rate services. */
const OTHER_PORT = 3418;
const OTHER_URL = `http://${HOST}:${OTHER_PORT}`;
/** Username of the account that signs the payouts of the Fond. */
export const FOND_USERNAME = 'fond';

async function answerOther(req: Request): Promise<Response> {
  if (new URL(req.url).pathname === '/spot') {
    return Response.json({ data: { amount: '100000' } });
  }
  if (req.method !== 'POST') {
    return Response.json([]);
  }
  const { text } = (await req.json()) as { text?: string[] };
  const translations = [text ?? []].flat().map((part) => ({
    detected_source_language: 'EN',
    text: part,
  }));
  return Response.json({ translations });
}

/**
 * Answers every name lookup with "no such name". Without it a request that asks
 * for the name of an outside service waits for the timeout of the lookup.
 */
function refuseNames(): ReturnType<typeof createSocket> {
  const socket = createSocket('udp4');
  socket.on('message', (query, { port, address }) => {
    const answer = Buffer.from(query);
    answer.writeUInt16BE(0x8183, 2);
    socket.send(answer, port, address);
  });
  return socket.bind(53, HOST);
}

async function waitFor(url: string, server: Bun.Subprocess): Promise<void> {
  for (const until = Date.now() + START_TIMEOUT_MS; ; await Bun.sleep(100)) {
    try {
      if ((await fetch(url)).ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    if (server.exitCode !== null || Date.now() > until) {
      throw new Error(`${url} did not answer`);
    }
  }
}

/**
 * Starts the stand-ins and the api.
 *
 * @param databaseUrl - Postgres database of this run alone; the api makes its tables.
 * @param sql - Connection to that database.
 * @returns What ends both.
 * @throws When one of them does not answer in time.
 */
export async function startStack(databaseUrl: string, sql: SQL): Promise<() => void> {
  // The one table the api expects and does not make itself.
  await sql.unsafe(await Bun.file('docs/schema/gift.sql').text());
  const key = (): string => randomBytes(32).toString('hex');
  const vapid = webpush.generateVAPIDKeys();
  const names = refuseNames();
  const other = Bun.serve({ hostname: HOST, port: OTHER_PORT, fetch: answerOther });
  // The address of the api as others see it, where it looks up its own members too.
  const tls = selfSignedPair();
  const front = Bun.serve({
    hostname: HOST,
    port: 443,
    tls,
    fetch: (req) => {
      const { pathname, search } = new URL(req.url);
      return fetch(`${API_URL}${pathname}${search}`, { headers: { accept: 'application/json' } });
    },
  });
  const standIns = Bun.spawn(['bun', 'e2e/shop-payment/stand-ins/server.ts'], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const api = Bun.spawn(['bun', '--no-env-file', 'src/index.ts'], {
    stdout: 'inherit',
    stderr: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      BIND_ADDR: `${HOST}:${API_PORT}`,
      PUBLIC_BASE_URL,
      CORS_ALLOWED_ORIGINS: WEBAUTHN_ORIGIN,
      WEBAUTHN_RP_ID: 'localhost',
      MEDIA_DIR: mkdtempSync(join(tmpdir(), 'media-')),
      NOSTR_NSEC_KEK: key(),
      RECOVERY_SHARE_KEK: key(),
      DEBUG_ALLOWED_SIGNERS_DIR: e2eOperatorKeys().signersDir,
      DEBUG_SIGNING_NAMESPACE: E2E_SIGNING_NAMESPACE,
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      PAYOUT_SIGNER: 'fond',
      FOND_USERNAME,
      // Key of the public payment ids; without it `GET /fond/payments` answers 503.
      SPEND_API_TOKEN: key(),
      LNURL_SERVER_URL: `http://${HOST}:${LNURL_PORT}`,
      LNURL_WEBHOOK_SECRET: WEBHOOK_SECRET,
      ORCHESTRA_BASE_URL: `https://${HOST}:${ORCHESTRA_PORT}`,
      ORCHESTRA_API_KEY,
      SHOP_EVM_RPC: JSON.stringify(
        Object.fromEntries(
          Object.entries(RPC_PORTS).map(([chainId, port]) => [chainId, `https://${HOST}:${port}`]),
        ),
      ),
      SHOP_REFUND_ADDRESS: REFUND_ADDRESS,
      BTC_FIAT_SPOT_URL: `${CONTROL_URL}/__spot`,
      BTC_USD_CANDLES_URL: OTHER_URL,
      BTC_USD_SPOT_URL: `${OTHER_URL}/spot`,
      FRANKFURTER_RATES_URL: OTHER_URL,
      TRANSLATE_URL: OTHER_URL,
      TRANSLATE_API_KEY: 'response-times',
      // The stand-ins serve TLS with a certificate made at start.
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
    },
  });
  const stop = (): void => {
    api.kill();
    standIns.kill();
    names.close();
    void other.stop(true);
    void front.stop(true);
  };
  try {
    await waitFor(`${CONTROL_URL}/__health`, standIns);
    await waitFor(`${API_URL}/healthz`, api);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
