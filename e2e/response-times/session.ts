/**
 * One measurement: starts the stack, sends every request of `requests.ts`
 * once, in order, and prints a record per answer:
 *
 *   response-time <when> <duration>ms <status> <METHOD> <pattern of the route>
 *
 * The time runs from sending the request until its whole answer is read.
 * `scripts/response-times/measure.mjs` runs this file in its container.
 */
import { SQL } from 'bun';
import { API_URL } from '../shop-payment/stand-ins/ports';
import { e2eOperatorKeys, e2eSign, type E2eOperatorLevel } from '../helpers/operator-keys';
import { sendAll } from './requests';
import { startStack } from './stack';

/** What a request carries besides its route. */
export interface Input {
  /** Values of the `:name` segments of the route. */
  params?: Record<string, string>;
  /** Query string, without the question mark. */
  query?: string;
  /** Bearer token. */
  as?: string | undefined;
  headers?: Record<string, string>;
  /** Body, sent as JSON. */
  json?: unknown;
  /** Body, sent as it is. */
  body?: string | Uint8Array<ArrayBuffer> | FormData;
}

/** An answer; `json` is empty when the body is no JSON object. */
export interface Answer {
  status: number;
  // The fields a later request needs differ per route, and a missing one shows as its refusal.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

/** Sends the requests and prints their records. */
export class Session {
  /** Tokens of the operator login, one per level. */
  readonly operator: Record<E2eOperatorLevel, string> = { read: '', write: '', admin: '' };

  /**
   * @param sql - The database, for the few rows no request can make.
   */
  constructor(readonly sql: SQL) {}

  /**
   * Send one request and print its record; an answer outside 200–399 is printed with its body.
   *
   * @param endpoint - Method and pattern of the route, as the list names it.
   * @param input - Values of the pattern, credentials and body.
   * @returns The answer.
   */
  async send(endpoint: string, input: Input = {}): Promise<Answer> {
    const [method = '', pattern = ''] = endpoint.split(' ');
    const path = pattern.replace(/:(\w+)/g, (_, name: string) =>
      encodeURIComponent(input.params?.[name] ?? 'missing'),
    );
    const headers = new Headers(input.headers);
    if (input.as !== undefined) {
      headers.set('authorization', `Bearer ${input.as}`);
    }
    if (input.json !== undefined) {
      headers.set('content-type', 'application/json');
    }
    const body = input.json === undefined ? input.body : JSON.stringify(input.json);
    const when = new Date().toISOString();
    const start = performance.now();
    const response = await fetch(`${API_URL}${path}${input.query ? `?${input.query}` : ''}`, {
      method,
      headers,
      redirect: 'manual',
      ...(body === undefined ? {} : { body }),
    });
    const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
    const ms = performance.now() - start;
    console.log(`response-time ${when} ${ms.toFixed(3)}ms ${response.status} ${endpoint}`);
    if (response.status < 200 || response.status >= 400) {
      console.log(`refused ${endpoint}: ${text.slice(0, 300)}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    return { status: response.status, json: json ?? {} };
  }

  /** Log the operator in at every level. */
  async logOperatorIn(): Promise<void> {
    const { readKey, writeKey, adminKey } = e2eOperatorKeys();
    const keys = { read: readKey, write: writeKey, admin: adminKey };
    for (const level of ['read', 'write', 'admin'] as const) {
      const { challenge } = (await this.send('GET /debug/auth/challenge')).json;
      const signature = e2eSign(keys[level], challenge);
      const login = await this.send('POST /debug/auth', { json: { challenge, signature } });
      this.operator[level] = login.json.token;
    }
  }
}

if (import.meta.main) {
  const databaseUrl = process.env['DATABASE_URL'] ?? '';
  const sql = new SQL(databaseUrl);
  const stop = await startStack(databaseUrl, sql);
  try {
    const session = new Session(sql);
    await session.logOperatorIn();
    await sendAll(session);
  } finally {
    stop();
  }
  process.exit();
}
