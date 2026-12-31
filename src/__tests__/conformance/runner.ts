/**
 * Runner of the OpenCryptoPay v2 conformance set
 * (`opencryptopay-v2-conformance.json`). It knows the set's schema and
 * nothing of this api: the world a case runs in (requests, time, actions)
 * comes from {@link CaseWorld}.
 */

import { createHash, randomInt } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { inspectBolt11 } from '@/lib/bolt11';

/** Values by variable name. */
export type Vars = Record<string, unknown>;

/** What one field must meet. */
interface Constraint {
  type?: string | string[];
  equals?: unknown;
  equalsPath?: string;
  oneOf?: unknown[];
  pattern?: string;
  ignoreCase?: boolean;
  contains?: unknown;
  subsetOf?: unknown[];
  minItems?: number;
  maxItems?: number;
  sameOrigin?: string;
  notBefore?: { var: string; offsetMs: number };
  registeredAssets?: boolean;
  optional?: boolean;
}

/** One side of a relation. */
interface Operand {
  path?: string;
  step?: string;
  var?: string;
  value?: unknown;
  fn?: string;
  args?: Record<string, unknown>;
}

/** A relation of two operands. */
interface Relation {
  left: Operand;
  right: Operand;
  compare: string;
  strength?: string;
}

/** A named body shape. */
interface BodyKind {
  required: Record<string, Constraint>;
  forbidden: string[];
  extends?: string;
  requiredOneOf?: string[][];
  exactFields?: string[];
  allowNonJson?: boolean;
}

/** Body rules of a step. */
interface BodyRules {
  kind?: string;
  required?: Record<string, Constraint>;
  forbidden?: string[];
  errorCode?: string;
  equals?: Relation[];
}

/** Bounds of the round trip. */
interface Timing {
  maxServerMs?: number;
  maxMs?: number;
  minMs?: number;
  shouldMaxMs?: number;
  strength?: string;
}

/** Status rule of a step. */
type StatusRule = number | { oneOf: number[] } | { range: [number, number] };

/** One step of a case. */
interface Step {
  name: string;
  request?: { method: string; url: string; query?: Record<string, unknown>; rawQuery?: string };
  expect?: {
    status: StatusRule;
    body?: BodyRules;
    timing?: Timing;
    capture?: Record<string, string>;
  };
  expectIf?: { status: number; when?: Relation; body: BodyRules }[];
  repeat?: { max: number; intervalMs?: number };
  retryOn503?: { untilMs: number };
  action?: string;
  args?: Record<string, unknown>;
  assert?: Relation[];
  derive?: { var: string; fn: string; from: Operand };
}

/** One case of the set. */
export interface ConformanceCase {
  id: string;
  profiles: string[];
  title: string;
  strength: string;
  needs: string[];
  providerKinds?: string[];
  steps: Step[];
}

/** The set. */
export interface ConformanceSet {
  version: string;
  providerKinds: Record<string, string[]>;
  errorCodes: Record<string, number>;
  bodyKinds: Record<string, BodyKind>;
  registry: { methods: string[]; assets: Record<string, string[]> };
  fixtures: Record<string, unknown>;
  cases: ConformanceCase[];
}

/** What a case runs in. */
export interface CaseWorld {
  /** Values of the offered fixtures. */
  vars: Vars;
  /** Epoch ms of the runner's clock. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  request: (url: string) => Promise<{ status: number; text: string }>;
  /** Run an action or a provider hook; the result is captured. */
  act: (action: string, args: Record<string, unknown>) => Promise<Vars>;
}

/** One answer with what the rules need of it. */
interface Answer {
  status: number;
  /** Parsed body, or `undefined` when it is no JSON. */
  body: unknown;
  sentAt: number;
  receivedAt: number;
}

/** A value a path found, or its absence. */
type Found = { present: true; value: unknown } | { present: false };

const ABSENT: Found = { present: false };
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
/** A v2 amount: plain decimal, no exponent, sign, leading or trailing zero. */
const AMOUNT = /^(0|[1-9]\d*)(\.\d*[1-9])?$/;
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Replace every `{name}` with its variable. */
function fill(template: string, vars: Vars, encode = false): string {
  return template.replace(/\{(\$?[A-Za-z]\w*)\}/g, (_, name: string) => {
    if (vars[name] === undefined) {
      throw new Error(`variable ${name} is not set`);
    }
    return encode ? encodeURIComponent(String(vars[name])) : String(vars[name]);
  });
}

function field(found: Found, name: string): Found {
  return found.present && isObject(found.value) && Object.hasOwn(found.value, name)
    ? { present: true, value: found.value[name] }
    : ABSENT;
}

function meets(element: unknown, conditions: string): boolean {
  return conditions.split('&').every((condition) => {
    const [, name, not, value] = /^(\w+)(!?)=(.*)$/.exec(condition)!;
    return isObject(element) && (String(element[name!]) === value) === (not === '');
  });
}

/** Every place a path names, present or absent. */
function find(body: unknown, path: string, vars: Vars): Found[] {
  let found: Found[] = [{ present: true, value: body }];
  for (const [, name, brackets] of fill(path, vars).matchAll(/([^.[\]]+)|\[([^\]]+)\]/g)) {
    found = found.flatMap((item): Found[] => {
      if (name !== undefined) {
        return [field(item, name)];
      }
      if (!item.present || !Array.isArray(item.value)) {
        return [ABSENT];
      }
      const elements = item.value.map((value: unknown) => ({ present: true as const, value }));
      if (brackets === '*') {
        return elements;
      }
      const matching = elements.filter((element) => meets(element.value, brackets!));
      return matching.length === 0 ? [ABSENT] : matching;
    });
  }
  return found;
}

function single(body: unknown, path: string, vars: Vars): unknown {
  const [first] = find(body, path, vars);
  return first?.present === true ? first.value : undefined;
}

/** A decimal, with an optional exponent, as an exact fraction of a power of ten. */
function decimal(value: unknown): { units: bigint; scale: number } {
  const match = /^(\d+)(?:\.(\d+))?(?:e(\d+))?$/i.exec(String(value));
  if (match === null) {
    throw new Error(`${String(value)} is no decimal`);
  }
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? 0);
  return exponent > fraction.length
    ? { units: BigInt(match[1]! + fraction.padEnd(exponent, '0')), scale: 0 }
    : { units: BigInt(match[1]! + fraction), scale: fraction.length - exponent };
}

function sameNumber(left: unknown, right: unknown): boolean {
  const [a, b] = [decimal(left), decimal(right)];
  return a.units * 10n ** BigInt(b.scale) === b.units * 10n ** BigInt(a.scale);
}

/** `units` divided by 10^`decimals`, as a decimal string. */
function shift(units: bigint, decimals: number): string {
  const digits = units.toString().padStart(decimals + 1, '0');
  return decimals === 0 ? digits : `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}

function uriAmount(uri: string, decimals: number): string {
  const query = new URLSearchParams(uri.slice(uri.indexOf('?') + 1));
  if (!uri.startsWith('ethereum:')) {
    return String(query.get('amount'));
  }
  const { units, scale } = decimal(query.get('uint256') ?? query.get('value'));
  if (units % 10n ** BigInt(scale) !== 0n) {
    throw new Error('the URI amount is no whole number of smallest units');
  }
  return shift(units / 10n ** BigInt(scale), decimals);
}

/** Issue time of a BOLT11: the first seven words of its data. */
function bolt11IssuedAt(pr: string): number {
  const words = pr.slice(pr.lastIndexOf('1') + 1).slice(0, 7);
  return [...words].reduce((seconds, word) => seconds * 32 + BECH32.indexOf(word), 0) * 1000;
}

/**
 * A quote ID nobody issued: the part after the last `.`, or without one the
 * last half, in random characters of the same alphabet.
 */
function forgeQuote(quote: string): string {
  const dot = quote.lastIndexOf('.');
  const keep = dot === -1 ? Math.floor(quote.length / 2) : dot + 1;
  const tail = quote.slice(keep);
  const alphabets = ['0123456789', '0123456789abcdef', '0123456789ABCDEF'];
  const alphabet =
    alphabets.find((set) => [...tail].every((char) => set.includes(char) || char === '-')) ??
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (;;) {
    const forged = tail.replace(/[A-Za-z0-9]/g, () => alphabet[randomInt(alphabet.length)]!);
    if (forged !== tail) {
      return quote.slice(0, keep) + forged;
    }
  }
}

function apply(fn: string, value: unknown, args: Record<string, unknown>, vars: Vars): unknown {
  const text = String(value);
  switch (fn) {
    case 'uriAmount':
      return uriAmount(text, Number(fill(String(args['decimals'] ?? 0), vars)));
    case 'bolt11Amount':
      return shift(BigInt(inspectBolt11(text)!.amountMsat), 11);
    case 'bolt11AmountMsat':
      return inspectBolt11(text)!.amountMsat;
    case 'bolt11DescriptionHash':
      return inspectBolt11(text)!.descriptionHash;
    case 'bolt11Expiry':
      return new Date(
        bolt11IssuedAt(text) + (inspectBolt11(text)!.expirySeconds ?? 3600) * 1000,
      ).toISOString();
    case 'sha256':
      return createHash('sha256').update(text, 'utf8').digest('hex');
    case 'btcToMsat': {
      const { units, scale } = decimal(text);
      return shift(units * 10n ** 11n, scale);
    }
    case 'forgeQuote':
      return forgeQuote(text);
    case 'v1ProofUrl':
      return text.replace('/cb', '/tx');
    default:
      throw new Error(`unknown function ${fn}`);
  }
}

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isObject(value);
    case 'integer':
      return Number.isInteger(value);
    case 'amount':
      return typeof value === 'string' && AMOUNT.test(value);
    case 'timestamp':
      return typeof value === 'string' && TIMESTAMP.test(value);
    case 'https-url':
      return typeof value === 'string' && value.startsWith('https://') && URL.canParse(value);
    default:
      return typeof value === type;
  }
}

/** Whether a `methods` element names a registered method with registered assets only. */
function isRegistered(element: unknown, registry: ConformanceSet['registry']): boolean {
  if (!isObject(element) || !Array.isArray(element['assets'])) {
    return false;
  }
  const same = (a: string) => (b: unknown) => String(b).toLowerCase() === a.toLowerCase();
  const method = registry.methods.find((name) => same(name)(element['method']));
  return (
    method !== undefined &&
    element['assets'].every(
      (row: unknown) =>
        isObject(row) &&
        (registry.assets[method] ?? []).some((name) => same(name)(row['asset'])),
    )
  );
}

/** The rules of one constraint a present value breaks. */
function broken(
  value: unknown,
  rule: Constraint,
  answer: Answer,
  vars: Vars,
  registry: ConformanceSet['registry'],
): string[] {
  const list = Array.isArray(value) ? (value as unknown[]) : null;
  const literal =
    rule.equals === '$status'
      ? answer.status
      : rule.equals === '$reasonPhrase'
        ? STATUS_CODES[answer.status]
        : rule.equals;
  const checks: [keyof Constraint, () => boolean][] = [
    ['type', () => [rule.type!].flat().some((type) => hasType(value, type))],
    ['equals', () => isDeepStrictEqual(value, literal)],
    ['equalsPath', () => isDeepStrictEqual(value, single(answer.body, rule.equalsPath!, vars))],
    ['oneOf', () => rule.oneOf!.includes(value)],
    [
      'pattern',
      () => new RegExp(fill(rule.pattern!, vars), rule.ignoreCase ? 'i' : '').test(String(value)),
    ],
    ['contains', () => list !== null && list.includes(rule.contains)],
    ['subsetOf', () => list !== null && list.every((item) => rule.subsetOf!.includes(item))],
    ['minItems', () => list !== null && list.length >= rule.minItems!],
    ['maxItems', () => list !== null && list.length <= rule.maxItems!],
    [
      'sameOrigin',
      () => new URL(String(value)).origin === new URL(fill(rule.sameOrigin!, vars)).origin,
    ],
    [
      'notBefore',
      () =>
        Date.parse(String(value)) >=
        Date.parse(String(vars[rule.notBefore!.var])) + rule.notBefore!.offsetMs,
    ],
    ['registeredAssets', () => isRegistered(value, registry)],
  ];
  return checks
    .filter(([name, check]) => rule[name] !== undefined && !check())
    .map(([name]) => `${name} ${JSON.stringify(rule[name])}, got ${JSON.stringify(value)}`);
}

/** Runs one case and keeps its variables, answers, and warnings. */
class CaseRun {
  readonly warnings: string[] = [];
  readonly #vars: Vars;
  readonly #answers = new Map<string, Answer>();
  /** Status of the first submission of each request step. */
  readonly #firstStatus = new Map<string, number>();

  constructor(
    readonly set: ConformanceSet,
    readonly world: CaseWorld,
  ) {
    this.#vars = { ...world.vars };
  }

  async step(step: Step): Promise<string[]> {
    if (step.request !== undefined) {
      return this.#requestStep(step);
    }
    if (step.derive !== undefined) {
      const { fn, from } = step.derive;
      this.#vars[step.derive.var] = apply(fn, this.#operand(from, null), {}, this.#vars);
      return [];
    }
    if (step.assert !== undefined) {
      return this.#relations(step.assert, null);
    }
    return this.#actionStep(step.action!, step.args ?? {});
  }

  async #actionStep(action: string, args: Record<string, unknown>): Promise<string[]> {
    if (action === 'wait') {
      await this.world.sleep(Number(args['ms']));
      return [];
    }
    if (action === 'waitUntil') {
      const until = Date.parse(String(this.#vars[String(args['var'])])) + Number(args['offsetMs']);
      await this.world.sleep(Math.max(0, until - this.world.now()));
      return [];
    }
    const only = args['ifFirstStatus'] as { step: string; status: number } | undefined;
    if (only !== undefined && this.#firstStatus.get(only.step) !== only.status) {
      return [];
    }
    const filled = Object.fromEntries(
      Object.entries(args).map(([key, value]) => [
        key,
        typeof value === 'string' ? fill(value, this.#vars) : value,
      ]),
    );
    Object.assign(this.#vars, await this.world.act(action, filled));
    return [];
  }

  async #requestStep(step: Step): Promise<string[]> {
    const attempts = step.repeat?.max ?? 1;
    let failures: string[] = [];
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) {
        await this.world.sleep(step.repeat?.intervalMs ?? 0);
      }
      this.#vars['$iteration'] = attempt;
      const warned = this.warnings.length;
      const answer = await this.#send(step);
      failures = this.#judge(step, answer);
      if (failures.length === 0) {
        this.#answers.set(step.name, answer);
        for (const [name, path] of Object.entries(step.expect?.capture ?? {})) {
          this.#vars[name] =
            path === '$status' || path === '$sentAt' || path === '$receivedAt'
              ? this.#vars[path]
              : single(answer.body, path, this.#vars);
        }
        return [];
      }
      if (attempt < attempts) {
        this.warnings.length = warned;
      }
    }
    return failures;
  }

  /** Send the request of a step, again while the answer is a 503 it may retry. */
  async #send(step: Step): Promise<Answer> {
    const url = this.#url(step.request!);
    const firstAt = this.world.now();
    for (;;) {
      const sentAt = this.world.now();
      const { status, text } = await this.world.request(url);
      const receivedAt = this.world.now();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      if (!this.#firstStatus.has(step.name)) {
        this.#firstStatus.set(step.name, status);
      }
      Object.assign(this.#vars, {
        $status: status,
        $sentAt: new Date(sentAt).toISOString(),
        $receivedAt: new Date(receivedAt).toISOString(),
      });
      const retryMs = Number(single(body, 'retryAfter', this.#vars) ?? 1) * 1000;
      if (
        step.retryOn503 === undefined ||
        status !== 503 ||
        receivedAt + retryMs - firstAt > step.retryOn503.untilMs
      ) {
        return { status, body, sentAt, receivedAt };
      }
      await this.world.sleep(retryMs);
    }
  }

  #url(request: NonNullable<Step['request']>): string {
    const url = fill(request.url, this.#vars);
    const pairs =
      request.rawQuery !== undefined
        ? fill(request.rawQuery, this.#vars, true)
        : Object.entries(request.query ?? {})
            .map(([key, value]) => {
              const text = isObject(value) ? JSON.stringify(value) : String(value);
              return `${key}=${encodeURIComponent(fill(text, this.#vars))}`;
            })
            .join('&');
    return pairs === '' ? url : `${url}${url.includes('?') ? '&' : '?'}${pairs}`;
  }

  #judge(step: Step, answer: Answer): string[] {
    const { status, body, timing } = step.expect!;
    const allowed =
      typeof status === 'number'
        ? answer.status === status
        : 'oneOf' in status
          ? status.oneOf.includes(answer.status)
          : answer.status >= status.range[0] && answer.status <= status.range[1];
    if (!allowed) {
      return [
        `status ${JSON.stringify(status)}, got ${answer.status} ${JSON.stringify(answer.body)}`,
      ];
    }
    const failures = this.#timing(timing ?? {}, answer.receivedAt - answer.sentAt);
    const also = (step.expectIf ?? []).filter(
      (entry) =>
        entry.status === answer.status &&
        (entry.when === undefined || this.#holds(entry.when, answer)),
    );
    for (const rules of [body ?? {}, ...also.map((entry) => entry.body)]) {
      failures.push(...this.#body(rules, answer));
    }
    return failures;
  }

  /**
   * Bounds on the runner's clock. `maxServerMs` is not judged here: the
   * clock of these tests stands still while the api works, and the server
   * time is measured by `scripts/response-times`.
   */
  #timing(timing: Timing, tookMs: number): string[] {
    const failures = [
      ...(timing.maxMs !== undefined && tookMs > timing.maxMs ? [`maxMs ${timing.maxMs}`] : []),
      ...(timing.minMs !== undefined && tookMs < timing.minMs ? [`minMs ${timing.minMs}`] : []),
    ].map((rule) => `${rule}, took ${tookMs}`);
    if (timing.shouldMaxMs !== undefined && tookMs > timing.shouldMaxMs) {
      this.warnings.push(`shouldMaxMs ${timing.shouldMaxMs}, took ${tookMs}`);
    }
    if (timing.strength === 'SHOULD') {
      this.warnings.push(...failures);
      return [];
    }
    return failures;
  }

  #body(rules: BodyRules, answer: Answer): string[] {
    const failures = [
      ...(rules.kind === undefined ? [] : this.#kind(rules.kind, answer)),
      ...this.#fields(rules.required ?? {}, rules.forbidden ?? [], answer),
    ];
    if (rules.errorCode !== undefined) {
      failures.push(
        ...this.#kind('v2-error', answer),
        ...this.#fields({ code: { equals: rules.errorCode } }, [], answer),
      );
      if (this.set.errorCodes[rules.errorCode] !== answer.status) {
        failures.push(`${rules.errorCode} came with HTTP ${answer.status}`);
      }
    }
    return [...failures, ...this.#relations(rules.equals ?? [], answer)];
  }

  #kind(name: string, answer: Answer): string[] {
    const kind = this.set.bodyKinds[name];
    if (kind === undefined) {
      throw new Error(`unknown body kind ${name}`);
    }
    if (!isObject(answer.body)) {
      return kind.allowNonJson === true ? [] : [`${name}: the body is no JSON object`];
    }
    const present = (path: string): boolean =>
      find(answer.body, path, this.#vars).every((found) => found.present);
    const failures = this.#fields(kind.required, kind.forbidden, answer);
    if (
      kind.requiredOneOf !== undefined &&
      !kind.requiredOneOf.some((paths) => paths.every(present))
    ) {
      failures.push(`requiredOneOf ${JSON.stringify(kind.requiredOneOf)}`);
    }
    if (
      kind.exactFields !== undefined &&
      !isDeepStrictEqual(Object.keys(answer.body).sort(), [...kind.exactFields].sort())
    ) {
      failures.push(`exactFields ${kind.exactFields.join()}, got ${Object.keys(answer.body)}`);
    }
    return [
      ...failures.map((failure) => `${name}: ${failure}`),
      ...(kind.extends === undefined ? [] : this.#kind(kind.extends, answer)),
    ];
  }

  #fields(required: Record<string, Constraint>, forbidden: string[], answer: Answer): string[] {
    const failures = Object.entries(required).flatMap(([path, rule]) =>
      find(answer.body, path, this.#vars).flatMap((found) => {
        if (!found.present) {
          return rule.optional === true ? [] : [`${path} is missing`];
        }
        return broken(found.value, rule, answer, this.#vars, this.set.registry).map(
          (text) => `${path}: ${text}`,
        );
      }),
    );
    return [
      ...failures,
      ...forbidden
        .filter((path) => find(answer.body, path, this.#vars).some((found) => found.present))
        .map((path) => `${path} is forbidden`),
    ];
  }

  #operand(operand: Operand, answer: Answer | null): unknown {
    let value: unknown;
    if (operand.path !== undefined) {
      const from = operand.step === undefined ? answer : this.#answers.get(operand.step);
      value = single(from?.body, operand.path, this.#vars);
    } else {
      value = operand.var === undefined ? operand.value : this.#vars[operand.var];
    }
    if (value === undefined) {
      throw new Error(`operand ${JSON.stringify(operand)} has no value`);
    }
    return operand.fn === undefined
      ? value
      : apply(operand.fn, value, operand.args ?? {}, this.#vars);
  }

  #holds(relation: Relation, answer: Answer | null): boolean {
    return holds(
      relation.compare,
      this.#operand(relation.left, answer),
      this.#operand(relation.right, answer),
    );
  }

  #relations(relations: Relation[], answer: Answer | null): string[] {
    return relations.flatMap((relation) => {
      const left = this.#operand(relation.left, answer);
      const right = this.#operand(relation.right, answer);
      if (holds(relation.compare, left, right)) {
        return [];
      }
      const text = `${JSON.stringify(relation.left)} ${relation.compare} ${JSON.stringify(relation.right)}: ${JSON.stringify(left)}, ${JSON.stringify(right)}`;
      if (relation.strength === 'SHOULD') {
        this.warnings.push(text);
        return [];
      }
      return [text];
    });
  }
}

function holds(compare: string, left: unknown, right: unknown): boolean {
  switch (compare) {
    case 'exact':
      return isDeepStrictEqual(left, right);
    case 'notEqual':
      return !isDeepStrictEqual(left, right);
    case 'numeric':
      return sameNumber(left, right);
    case 'set':
      return isDeepStrictEqual(new Set(left as unknown[]), new Set(right as unknown[]));
    case 'after':
      return Date.parse(String(left)) > Date.parse(String(right));
    case 'notAfter':
      return Date.parse(String(left)) <= Date.parse(String(right));
    default:
      throw new Error(`unknown comparison ${compare}`);
  }
}

/**
 * Run one case of the set.
 *
 * @param set - The set.
 * @param testCase - The case.
 * @param world - The world it runs in.
 * @returns The broken SHOULD rules.
 * @throws Error naming the step and the rules when a MUST rule is broken.
 */
export async function runCase(
  set: ConformanceSet,
  testCase: ConformanceCase,
  world: CaseWorld,
): Promise<string[]> {
  const run = new CaseRun(set, world);
  for (const step of testCase.steps) {
    const failures = await run.step(step);
    if (failures.length > 0) {
      const text = `${testCase.id} step ${step.name}: ${failures.join('; ')}`;
      if (testCase.strength === 'SHOULD') {
        return [...run.warnings, text];
      }
      throw new Error(text);
    }
  }
  return run.warnings;
}
