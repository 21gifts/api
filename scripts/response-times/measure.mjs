#!/usr/bin/env node
/**
 * Measures the response times of the endpoints and enters them into
 * docs/response-times.csv.
 *
 *   node scripts/response-times/measure.mjs                    every endpoint
 *   node scripts/response-times/measure.mjs --base <commit>    those the change touches
 *   node scripts/response-times/measure.mjs '<endpoint>' ...   these
 *
 * It always sends every request (e2e/response-times/), because most of them
 * need what an earlier one made, and enters only the asked rows, each with its
 * slowest answer. The api
 * runs with a Postgres of its own in a Docker network without a way out: no
 * request can reach a real service. Needs Docker and the packages.
 *
 * Exit 0: every asked endpoint has a value, also when it is over the bound,
 * 1: one was refused and keeps its row, 70: the measurement did not run.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { endpointFiles } from '../check-handbook.mjs';
import { ROOT } from '../heavy-runs/definition.mjs';
import { cleanUp, docker, runCommand, startDatabase } from '../heavy-runs/prepare.mjs';
import { changeSince } from './touched.mjs';
import { main as update, parseRecords } from './update.mjs';

const NOT_RUN = 70;
const IMAGE = '21gifts-api-response-times';
/** The base of the Dockerfile, with the two programs the requests need. */
const DOCKERFILE = `FROM oven/bun:1.4.4-alpine
RUN apk add --no-cache openssh-keygen openssl
`;
/** The host the api is reached at; its name leads to the container itself. */
const PUBLIC_HOST = 'gifts.example.com';
const TIME_LIMIT = '300';

/**
 * The asked endpoints.
 * @param {string[]} args
 * @param {string[]} endpoints
 * @param {(base: string) => string[]} touchedSince
 * @returns {string[]}
 */
export function askedOf(args, endpoints, touchedSince) {
  if (!args.length) return endpoints;
  const [option, base, ...rest] = args;
  if (option === '--base' && base && !rest.length) return touchedSince(base);
  const unknown = args.filter((name) => !endpoints.includes(name));
  if (unknown.length) {
    throw new Error(
      `no endpoint: ${unknown.join(', ')}\nusage: measure.mjs [--base <commit> | '<endpoint>' ...]`,
    );
  }
  return args;
}

/**
 * The record of each asked endpoint in the output of a measurement, the slowest
 * when it was sent several times, and the asked endpoints without an answer
 * that counts, with what was answered.
 * @param {string} output
 * @param {string[]} asked
 * @returns {{ records: string[], missing: string[] }}
 */
export function resultOf(output, asked) {
  const lines = output.split('\n');
  /** @type {Map<string, { ms: number, line: string }>} */
  const slowest = new Map();
  for (const line of lines) {
    const [record] = parseRecords(line);
    if (!record || record.status < 200 || record.status >= 400) continue;
    const { endpoint, ms } = record;
    if (ms > (slowest.get(endpoint)?.ms ?? -1)) slowest.set(endpoint, { ms, line });
  }
  const records = asked.flatMap((name) => slowest.get(name)?.line ?? []);
  const missing = asked
    .filter((name) => !slowest.has(name))
    .map((name) => {
      const refusal = lines.find((line) => line.startsWith(`refused ${name}: `));
      return refusal ?? `not asked ${name}: e2e/response-times/requests.ts has no request for it`;
    });
  return { records, missing };
}

/** Sends every request in a network of its own and gives the output. */
async function measure() {
  const id = `response-times-${crypto.randomBytes(4).toString('hex')}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${id}-`));
  const undo = [() => fs.rmSync(dir, { recursive: true, force: true })];
  try {
    fs.writeFileSync(path.join(dir, 'Dockerfile'), DOCKERFILE);
    await docker(['build', '-q', '-t', IMAGE, dir]);
    undo.push(() => docker(['network', 'rm', id]));
    await docker(['network', 'create', '--internal', id]);
    const database = `${id}-database`;
    undo.push(() => docker(['rm', '-f', '-v', database]));
    await startDatabase('postgres:16', database, ['--network', id]);
    const format = `{{(index .NetworkSettings.Networks "${id}").IPAddress}}`;
    const address = await docker(['inspect', '-f', format, database]);
    // The name server of the stack, which knows no name.
    const names = path.join(dir, 'resolv.conf');
    fs.writeFileSync(names, 'nameserver 127.0.0.1\n');
    undo.push(() => docker(['rm', '-f', `${id}-api`]).catch(() => undefined));
    const { code, output } = await runCommand(
      [
        ...['docker', 'run', '--rm', '--init', '--name', `${id}-api`, '--network', id],
        ...['--add-host', `${PUBLIC_HOST}:127.0.0.1`, '-v', `${names}:/etc/resolv.conf:ro`],
        ...['-v', `${ROOT}:/app:ro`, '-w', '/app'],
        ...['-e', `E2E_PUBLIC_BASE_URL=https://${PUBLIC_HOST}`],
        ...['-e', `DATABASE_URL=postgres://gifts:gifts@${address}:5432/gifts`],
        // A local .env stays out: it can name real services.
        ...[IMAGE, 'timeout', TIME_LIMIT, 'bun', '--no-env-file', 'e2e/response-times/session.ts'],
      ],
      { isQuiet: true },
    );
    if (code !== 0) {
      throw new Error(
        `${output.slice(-4000)}\nthe measurement ended with ${code}: nothing entered`,
      );
    }
    return output;
  } finally {
    await cleanUp(undo);
  }
}

async function main(args, { log = console.log } = {}) {
  const asked = askedOf(
    args,
    [...endpointFiles(ROOT).keys()],
    (base) => changeSince(ROOT, base).touched,
  );
  if (!asked.length) {
    log('the change touches no endpoint');
    return 0;
  }
  const { records, missing } = resultOf(await measure(), asked);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-')), 'records.log');
  try {
    fs.writeFileSync(file, `${records.join('\n')}\n`);
    for (const record of records) log(record);
    for (const line of missing) log(line);
    update([file], { log });
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
  return missing.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = NOT_RUN;
    },
  );
}
