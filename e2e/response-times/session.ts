/**
 * One measurement: starts the stack, sends every request of `requests.ts`
 * in order, and prints a record per answer:
 *
 *   response-time <when> <duration>ms <status> <METHOD> <pattern of the route>
 *
 * The time runs from sending the request until its whole answer is read, or
 * until the first bytes of a stream of events, which has no end.
 * `scripts/response-times/measure.mjs` runs this file in its container.
 */
import { SQL } from 'bun';
import { API_URL } from '../shop-payment/stand-ins/ports';
import { e2eOperatorKeys, e2eSign, type E2eOperatorLevel } from '../helpers/operator-keys';
import { text } from './answer';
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
  /** The answer is a stream of events: only its first bytes are read. */
  stream?: true;
}

/** An answer; `json` is undefined when the body is no JSON. */
export interface Answer {
  status: number;
  json: unknown;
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
    let answer: string;
    if (input.stream === true && response.ok) {
      const reader = response.body!.getReader();
      answer = Buffer.from((await reader.read()).value ?? []).toString('utf8');
      void reader.cancel();
    } else {
      answer = Buffer.from(await response.arrayBuffer()).toString('utf8');
    }
    const ms = performance.now() - start;
    const { status } = response;
    process.stdout.write(`response-time ${when} ${ms.toFixed(3)}ms ${status} ${endpoint}\n`);
    if (status < 200 || status >= 400) {
      process.stdout.write(`refused ${endpoint}: ${answer.slice(0, 300)}\n`);
    }
    let json: unknown;
    try {
      json = JSON.parse(answer);
    } catch {
      json = undefined;
    }
    return { status, json };
  }

  /** Log the operator in at every level. */
  async logOperatorIn(): Promise<void> {
    const { readKey, writeKey, adminKey } = e2eOperatorKeys();
    const keys = { read: readKey, write: writeKey, admin: adminKey };
    for (const level of ['read', 'write', 'admin'] as const) {
      const asked = await this.send('GET /debug/auth/challenge');
      const challenge = text(asked.json, 'challenge');
      const signature = e2eSign(keys[level], challenge);
      const login = await this.send('POST /debug/auth', { json: { challenge, signature } });
      this.operator[level] = text(login.json, 'token');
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
