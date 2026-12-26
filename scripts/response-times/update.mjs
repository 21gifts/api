#!/usr/bin/env node
/**
 * Keeps docs/response-times.csv: one row per endpoint of the code with its last
 * measured response time. `0,0` is an endpoint without a measurement.
 *
 *   node scripts/response-times/update.mjs <log> ...       enters the records of these logs
 *   node scripts/response-times/update.mjs                 a row per endpoint of the code
 *   node scripts/response-times/update.mjs --check         red when the rows are not the endpoints
 *   node scripts/response-times/update.mjs --ignore <time> '<endpoint>' ...   at most 30 days
 *   node scripts/response-times/update.mjs --unignore '<endpoint>' ...        ends that
 *
 * A record is a line of its own with the pattern of the route, never the path
 * that was opened:
 *
 *   response-time 2027-01-31T08:58:08.537Z 18.042ms 200 GET /messages/:id
 *
 * A newer record replaces the row. Not taken, but counted in the output: a
 * refused or failed request (a status below 200 or from 400), which did not do
 * the work of its endpoint, a name without a row, and a time that does not
 * exist or is still to come. A value within the bound of 100 ms ends the
 * ignoring of its row; one over it is entered as it is.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { endpointFiles } from '../check-handbook.mjs';
import { ROOT } from '../heavy-runs/definition.mjs';
import { IGNORED, ignoreOf, isTime } from '../lists/ignored-until.mjs';

export const FILE = 'docs/response-times.csv';
export const HEADER = `endpoint,duration_ms,measured_at,${IGNORED}`;
export const BOUND_MS = 100;

const TIME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z`;
const ENDPOINT = String.raw`[A-Z]+ /[\w/:.-]*`;
const RECORD = new RegExp(
  `^response-time (${TIME}) (\\d{1,12}(?:\\.\\d+)?)ms (\\d{3}) (${ENDPOINT})$`,
);
const ROW = new RegExp(`^(${ENDPOINT}),(?:(\\d+\\.\\d),(${TIME})|0,0),([^,]*)$`);

const compare = (one, other) => (one < other ? -1 : one > other ? 1 : 0);
const pathOf = (endpoint) => endpoint.slice(endpoint.indexOf('/'));

/** Sorts endpoints by path, then by method. */
export const byPath = (one, other) => compare(pathOf(one), pathOf(other)) || compare(one, other);

const isPastTime = (time, now) => isTime(time) && Date.parse(time) <= now;

/** One decimal, and never a value over the bound that reads as one within it. */
export function formatDuration(ms) {
  const rounded = ms.toFixed(1);
  return ms > BOUND_MS && Number(rounded) <= BOUND_MS ? (BOUND_MS + 0.1).toFixed(1) : rounded;
}

/**
 * The rows of the list by endpoint; throws on a row it cannot read.
 * @param {string} text
 * @returns {Map<string, { duration: string, measuredAt: string, until: string }>}
 */
export function parseCsv(text) {
  const [header, ...lines] = text.split('\n');
  if (header !== HEADER || lines.pop() !== '') {
    throw new Error(`the first line is not ${HEADER}, or the last line is cut`);
  }
  const rows = new Map();
  for (const line of lines) {
    const [, endpoint, duration = '', measuredAt = '', until] = ROW.exec(line) ?? [];
    if (!endpoint || (measuredAt && !isTime(measuredAt))) throw new Error(`not a row: ${line}`);
    if (rows.has(endpoint)) throw new Error(`two rows for ${endpoint}`);
    rows.set(endpoint, { duration, measuredAt, until });
  }
  return rows;
}

/**
 * @param {ReturnType<typeof parseCsv>} rows
 * @returns {string}
 */
export function formatCsv(rows) {
  const lines = [...rows].map(
    ([endpoint, { duration, measuredAt, until }]) =>
      `${endpoint},${duration || 0},${measuredAt || 0},${until}`,
  );
  return `${[HEADER, ...lines].join('\n')}\n`;
}

/**
 * The records in a log.
 * @param {string} text
 * @returns {Array<{ measuredAt: string, ms: number, status: number, endpoint: string }>}
 */
export const parseRecords = (text) =>
  text
    .split('\n')
    .map((line) => RECORD.exec(line.trimEnd()))
    .filter((match) => match !== null)
    .map(([, measuredAt, ms, status, endpoint]) => ({
      measuredAt,
      ms: Number(ms),
      status: Number(status),
      endpoint,
    }));

/**
 * The rows of exactly these endpoints, renewed by the records.
 * @param {ReturnType<typeof parseCsv>} rows
 * @param {string[]} endpoints
 * @param {ReturnType<typeof parseRecords>} records
 * @param {number} now
 */
export function renew(rows, endpoints, records, now) {
  const next = new Map(
    [...endpoints]
      .sort(byPath)
      .map((name) => [name, rows.get(name) ?? { duration: '', measuredAt: '', until: '' }]),
  );
  const skipped = { refused: 0, unknown: 0, time: 0 };
  for (const { measuredAt, ms, status, endpoint } of records) {
    const row = next.get(endpoint);
    if (!isPastTime(measuredAt, now)) skipped.time += 1;
    else if (status < 200 || status >= 400) skipped.refused += 1;
    else if (!row) skipped.unknown += 1;
    else if (measuredAt > row.measuredAt) {
      const until = ms <= BOUND_MS ? '' : row.until;
      next.set(endpoint, { duration: formatDuration(ms), measuredAt, until });
    }
  }
  return { rows: next, skipped };
}

function summarize(rows) {
  const measured = [...rows.values()].filter((row) => row.duration);
  const over = measured.filter((row) => Number(row.duration) > BOUND_MS);
  return `${rows.size} endpoints, ${measured.length} measured, ${over.length} over ${BOUND_MS} ms`;
}

/**
 * @param {string[]} args
 * @param {{ root?: string, log?: (line: string) => void, now?: number }} [options]
 * @returns {number} The exit code.
 */
export function main(args, { root = ROOT, log = console.log, now = Date.now() } = {}) {
  const file = path.join(root, FILE);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : `${HEADER}\n`;
  const old = parseCsv(text);
  const change = ignoreOf(args, now);
  if (change) {
    for (const name of change.names) {
      if (!old.has(name)) throw new Error(`no row for ${name}`);
      old.set(name, { ...old.get(name), until: change.until });
    }
    fs.writeFileSync(file, formatCsv(old));
    log(`${change.names.length} rows ignored until ${change.until || 'now'}`);
    return 0;
  }

  const isCheck = args[0] === '--check';
  if (args.some((arg) => arg.startsWith('-')) && !(isCheck && args.length === 1)) {
    throw new Error('usage: update.mjs [<log> ...], --check, --ignore or --unignore');
  }
  const logs = isCheck ? [] : args;
  const records = logs.flatMap((name) => parseRecords(fs.readFileSync(name, 'utf8')));
  const { rows, skipped } = renew(old, [...endpointFiles(root).keys()], records, now);
  const after = formatCsv(rows);
  parseCsv(after); // An endpoint whose name the list cannot hold stops here.
  log(summarize(rows));
  if (isCheck) {
    if (after === text) return 0;
    for (const name of rows.keys()) if (!old.has(name)) log(`no row for ${name}`);
    for (const name of old.keys()) if (!rows.has(name)) log(`no endpoint for the row ${name}`);
    log(`${FILE} is not current: run node scripts/response-times/update.mjs`);
    return 1;
  }
  if (logs.length) {
    log(
      `${records.length} records, not taken: ${skipped.refused} refused or failed, ` +
        `${skipped.unknown} without a row, ${skipped.time} with a wrong time`,
    );
  }
  fs.writeFileSync(file, after);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
