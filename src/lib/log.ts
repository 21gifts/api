import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import type { ApiLogStore } from '@/lib/api-log';
import type { AuthStore } from '@/lib/auth/store';
import { resolveRequestAuth } from '@/lib/request-auth';
import type { OperatorKeyGrant, OperatorLogin } from '@/lib/operator-login';
import { readCheckedRequestMeta, type TrustedProxies } from '@/lib/client-address';
import { presentClientFields, type ClientRequestMeta } from '@/lib/request-meta';

/** JSON-serialisable event fields. No nested objects. */
export type LogFields = { readonly [key: string]: string | number | boolean };

/** Optional persistence hook for {@link logEvent}. Must not be the store itself. */
export type DiagnosticSink = (event: string, fields: LogFields | undefined) => void;

let diagnosticSink: DiagnosticSink | null = null;
let diagnosticSinkDepth = 0;
const requestClientFields = new AsyncLocalStorage<ReturnType<typeof presentClientFields>>();

/**
 * Install or clear the diagnostic persistence hook used by {@link logEvent}.
 *
 * @param next - Sink to call after the console line, or `null` to disable.
 * @returns void
 */
export function setDiagnosticSink(next: DiagnosticSink | null): void {
  diagnosticSink = next;
}

/** Printed in place of an email-shaped value, and of `address` when no key is set. */
const ADDRESS_MARKER = '[address]';
/**
 * `local@domain.tld` anywhere in a value, with the `@` literal or
 * percent-encoded (`%40`). Bounded repeats keep the scan linear; 255 is the
 * longest address `normalizeLightningAddress` accepts.
 */
const EMAIL_SHAPED = /[A-Za-z0-9._%+-]{1,255}(?:@|%40)[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}/g;
/** Hex characters of the HMAC kept as `addressRef`. */
const ADDRESS_REF_LENGTH = 12;

let addressRefKey: string | null = null;

/**
 * Install or clear the key that turns `address` into `addressRef` on the
 * console line of {@link logEvent}.
 *
 * The key is trimmed. `undefined`, `null`, and a blank value clear it; the
 * console line then prints the fixed marker `[address]` for `address`.
 *
 * @param key - Log reference key (`SPEND_API_TOKEN`), or nothing to clear.
 * @returns void
 */
export function setAddressRefKey(key: string | null | undefined): void {
  const trimmed = key?.trim() ?? '';
  addressRefKey = trimmed === '' ? null : trimmed;
}

/**
 * Caller fields as the console line prints them. A string `address` becomes
 * `addressRef` (first 12 hex characters of HMAC-SHA256 over the lower-cased
 * value) or, without a key, the marker. Every other string has each
 * email-shaped part replaced by the marker.
 */
function consoleFields(fields: LogFields): LogFields {
  const out: { [key: string]: string | number | boolean } = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== 'string') {
      out[key] = value;
    } else if (key !== 'address') {
      out[key] =
        value.includes('@') || value.includes('%40')
          ? value.replace(EMAIL_SHAPED, ADDRESS_MARKER)
          : value;
    } else if (addressRefKey === null) {
      out[key] = ADDRESS_MARKER;
    } else {
      out['addressRef'] = createHmac('sha256', addressRefKey)
        .update(value.toLowerCase())
        .digest('hex')
        .slice(0, ADDRESS_REF_LENGTH);
    }
  }
  return out;
}

/**
 * Write one operator-facing JSON line.
 *
 * Uses `console.warn` (CONTRIBUTING forbids `console.log`).
 * Always includes `ts` (ISO-8601) and `event`. The console line never carries
 * a Lightning Address: a string `address` field is printed as `addressRef`
 * (see {@link setAddressRefKey}), and an email-shaped part of any other
 * string field is printed as `[address]`. Request client fields are printed
 * unchanged. When a sink is set and this call is not already inside a sink,
 * the sink runs after the console line and receives the fields as passed,
 * including `address`. A throwing sink does not escape. A sink that calls
 * {@link logEvent} still prints, but does not re-enter the sink.
 *
 * @param event - Dotted event name, e.g. `auth.login.ok`.
 * @param fields - Extra fields; omit rather than passing empty strings unless the spec says otherwise.
 * @returns void
 */
export function logEvent(event: string, fields?: LogFields): void {
  const storedFields = requestClientFields.getStore();
  const merged = storedFields === undefined ? fields : { ...storedFields, ...fields };
  console.warn(
    JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...storedFields,
      ...(fields === undefined ? undefined : consoleFields(fields)),
    }),
  );
  if (diagnosticSink === null || diagnosticSinkDepth !== 0) {
    return;
  }
  diagnosticSinkDepth += 1;
  try {
    diagnosticSink(event, merged);
  } catch {
    // Sink failures must not escape logEvent.
  } finally {
    diagnosticSinkDepth -= 1;
  }
}

const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z]{1,40}$/;
const SAFE_DRIVER_FIELD_PATTERN = /^[A-Za-z0-9_]{1,40}$/;

/**
 * Allowlisted scalar fields for a caught error, without any free text.
 *
 * Keeps `name` (ASCII letters, 1–40 characters) and string `code` / `errno`
 * (ASCII alphanumerics and underscores, 1–40 characters). The message is never
 * included: database and fetch errors can embed offending values or callback
 * URLs, and a length cut is not redaction.
 *
 * @param error - Caught value of any type.
 * @returns Fields safe to pass to {@link logEvent}; empty for values outside the allowlist.
 */
export function errorLogFields(error: unknown): LogFields {
  const fields: { [key: string]: string } = {};
  if (error instanceof Error && SAFE_ERROR_NAME_PATTERN.test(error.name)) {
    fields['name'] = error.name;
  }
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; errno?: unknown };
    if (typeof candidate.code === 'string' && SAFE_DRIVER_FIELD_PATTERN.test(candidate.code)) {
      fields['code'] = candidate.code;
    }
    if (typeof candidate.errno === 'string' && SAFE_DRIVER_FIELD_PATTERN.test(candidate.errno)) {
      fields['errno'] = candidate.errno;
    }
  }
  return fields;
}

/**
 * Redact capability-URL and held-share box path segments before request
 * logging.
 *
 * A raw `/view/<secret>` would print the durable view key. The first
 * segment after `/view/` is replaced with `:viewKey`, including when a
 * trailing slash or extra segments follow. The segment after
 * `/me/held-shares/` is replaced with `:id`, so no log ties a holder to a
 * box id. `/view` and `/me/held-shares` alone and unrelated paths are
 * unchanged.
 *
 * @param path - Request path without the query string.
 * @returns Redacted path for `http.request` logs.
 */
export function requestLogPath(path: string): string {
  return path
    .replace(/^\/view\/[^/]+/, '/view/:viewKey')
    .replace(/^\/me\/held-shares\/[^/]+/, '/me/held-shares/:id');
}

/** Collaborators {@link requestLog} needs to persist `api_log` rows. */
export interface RequestLogDeps {
  /** HTTP audit log persistence. */
  apiLogStore: ApiLogStore;
  /** Auth persistence for session classification. */
  authStore: AuthStore;
  /** Peers that may name the client whose address is logged. */
  trustedProxies: TrustedProxies;
  /** SSH key login whose key tokens are logged with their operator name. */
  operatorLogin?: OperatorLogin | undefined;
  /** Clock returning epoch milliseconds (default: `Date.now`). */
  now?: () => number;
  /**
   * When `true`, wait until the audit write finishes or fails before the
   * middleware returns. Production leaves this unset: a waiting write holds
   * the HTTP response, so a stuck insert keeps the client on an open request.
   */
  awaitWrite?: boolean;
}

/** Fields captured before the audit write, so the write does not touch the Hono context. */
interface RequestLogCapture {
  /** HTTP method. */
  method: string;
  /** Redacted path. */
  path: string;
  /** Response status. */
  status: number;
  /** Handler duration in milliseconds. */
  ms: number;
  /** Authorization header, or `undefined`. */
  authorizationHeader: string | undefined;
  /** Clock reading when the request arrived; the bearer is classified at this instant. */
  requestAt: number;
  /**
   * Key-token grant resolved when the request arrived (`null`: no key token,
   * or that lookup failed), or `undefined` when there is no key login.
   */
  keyGrant: OperatorKeyGrant | null | undefined;
  /** Validated client metadata with the checked client address. */
  meta: ClientRequestMeta;
}

/**
 * Classify the bearer and append one `api_log` row.
 *
 * Auth failure still stores `authKind: 'none'`. A store failure logs
 * `api_log.write.failed` and does not throw.
 *
 * @param deps - Audit store, auth store, optional key login, and optional clock.
 * @param captured - Method, path, status, duration, and client metadata.
 * @returns Resolves when the write has finished or failed.
 */
async function writeRequestLog(deps: RequestLogDeps, captured: RequestLogCapture): Promise<void> {
  const clock = deps.now ?? Date.now;
  let accountId: string | null = null;
  let authKind: 'session' | 'debug' | 'spend' | 'none' = 'none';
  let operator: string | null = null;
  try {
    const auth = await resolveRequestAuth({
      authorizationHeader: captured.authorizationHeader,
      operatorLogin: deps.operatorLogin,
      keyGrant: captured.keyGrant,
      authStore: deps.authStore,
      now: captured.requestAt,
    });
    accountId = auth.accountId;
    authKind = auth.authKind;
    operator = auth.operator;
  } catch {
    accountId = null;
    authKind = 'none';
    operator = null;
  }
  try {
    await deps.apiLogStore.append({
      id: crypto.randomUUID(),
      createdAt: new Date(clock()),
      method: captured.method,
      path: captured.path,
      status: captured.status,
      ms: captured.ms,
      accountId,
      authKind,
      operator,
      clientIp: captured.meta.clientIp,
      clientCountry: captured.meta.clientCountry,
      cfRay: captured.meta.cfRay,
      userAgent: captured.meta.userAgent,
      acceptLanguage: captured.meta.acceptLanguage,
      origin: captured.meta.origin,
    });
  } catch {
    logEvent('api_log.write.failed');
  }
}

/**
 * Hono middleware: one `http.request` event after the handler, then one
 * `api_log` row. Skips `/healthz` and `OPTIONS` (stdout and store). Never
 * includes the query string, body, Authorization, or tokens. Redacts
 * `/view/<segment>` and `/me/held-shares/<segment>` via {@link requestLogPath}. The audit write does not
 * delay the response unless {@link RequestLogDeps.awaitWrite} is set, so a
 * stuck insert cannot hold the client open. A store write failure logs
 * `api_log.write.failed` and does not replace the response. With
 * `operatorLogin`, the grant of a key token is resolved once before the
 * handler and carried to the audit write; a bearer that is no key token
 * costs no lookup there. A failed lookup logs `api_log.key_lookup.failed`
 * and is not repeated: the row is then classified without a key token.
 * `clientIp` is the checked address of {@link readCheckedRequestMeta}.
 *
 * @param deps - Audit store, auth store, trusted proxies, optional key login, and optional clock.
 * @returns Middleware that emits `http.request` with method, path, status, and ms.
 */
export function requestLog(deps: RequestLogDeps): MiddlewareHandler {
  return async (c, next) => {
    const meta = readCheckedRequestMeta(c, deps.trustedProxies);
    return requestClientFields.run(presentClientFields(meta), async () => {
      const started = Date.now();
      const requestAt = (deps.now ?? Date.now)();
      // The operator of a key token is resolved once, when the request arrives, and carried to
      // the audit write, so the row keeps it even if the token row is gone by then.
      let keyGrant: OperatorKeyGrant | null | undefined;
      if (deps.operatorLogin !== undefined) {
        try {
          keyGrant = await deps.operatorLogin.resolveBearer(
            c.req.header('authorization'),
            requestAt,
          );
        } catch (error) {
          // Not looked up again at write time: the row is classified without a key token.
          keyGrant = null;
          logEvent('api_log.key_lookup.failed', errorLogFields(error));
        }
      }
      await next();
      if (c.req.method === 'OPTIONS' || c.req.path === '/healthz') {
        return;
      }
      const ms = Date.now() - started;
      const captured: RequestLogCapture = {
        method: c.req.method,
        path: requestLogPath(c.req.path),
        status: c.res.status,
        ms,
        authorizationHeader: c.req.header('authorization'),
        requestAt,
        keyGrant,
        meta,
      };
      logEvent('http.request', {
        method: captured.method,
        path: captured.path,
        status: captured.status,
        ms: captured.ms,
      });
      const write = writeRequestLog(deps, captured);
      if (deps.awaitWrite === true) {
        await write;
        return;
      }
      void write.catch(() => {
        /* v8 ignore next -- writeRequestLog already swallows auth and append failures */
        logEvent('api_log.write.failed');
      });
    });
  };
}
