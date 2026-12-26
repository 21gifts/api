#!/usr/bin/env node
/**
 * Judges docs/response-times.csv against the endpoints of the code. It reads
 * files only and measures nothing.
 *
 *   node scripts/response-times/check.mjs                    every row, as a release needs it
 *   node scripts/response-times/check.mjs --base <commit>    the endpoints the change touches
 *   ... --root <directory>                                   the files of another checkout
 *   ... --due                                                only the names of the due endpoints
 *
 * Exit 0: passed, 1: red, 2: not judged. A missing row and one without an
 * endpoint are always red. For a release a value over the bound of 100 ms is
 * red as well; for a change the report names it, and a touched row only has to
 * be renewed. An ignored row is never due, but the report always names it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { endpointFiles } from '../check-handbook.mjs';
import { ROOT } from '../heavy-runs/definition.mjs';
import {
  MAX_AGE_HOURS,
  checkOptions,
  ignoreText,
  ignoresOf,
  section,
} from '../lists/ignored-until.mjs';
import { changeSince } from './touched.mjs';
import { BOUND_MS, FILE, HEADER, byPath, parseCsv } from './update.mjs';

/** The last value of a row in words. */
const valueOf = ({ duration, measuredAt }) =>
  duration ? `${duration} ms, measured at ${measuredAt}` : 'not measured';

const isOver = (row) => Number(row.duration) > BOUND_MS;

/**
 * Why a release finds the row due, or undefined.
 * @param {{ duration: string, measuredAt: string }} row
 * @param {number} now
 * @returns {string | undefined}
 */
export function releaseReason(row, now) {
  if (!row.duration) return 'not measured';
  const age = now - Date.parse(row.measuredAt);
  if (age < 0) return 'in the future';
  if (age > MAX_AGE_HOURS * 3_600_000) return `older than ${MAX_AGE_HOURS} h`;
  return isOver(row) ? `over ${BOUND_MS} ms` : undefined;
}

/**
 * Why a change that touches the endpoint finds its row due, or undefined.
 * @param {{ duration: string, measuredAt: string }} row
 * @param {{ measuredAt: string } | undefined} before The row of the base.
 * @param {number} now
 * @returns {string | undefined}
 */
export function changeReason(row, before, now) {
  if (!row.duration) return 'not measured';
  if (Date.parse(row.measuredAt) > now) return 'in the future';
  return row.measuredAt > (before?.measuredAt ?? '') ? undefined : 'not renewed';
}

function judge(root, base, now) {
  const rows = parseCsv(fs.readFileSync(path.join(root, FILE), 'utf8'));
  const endpoints = [...endpointFiles(root).keys()].sort(byPath);
  const wrongRows = [
    ...endpoints.filter((name) => !rows.has(name)).map((name) => `${name}: without a row`),
    ...[...rows.keys()]
      .filter((name) => !endpoints.includes(name))
      .map((name) => `${name}: a row without an endpoint`),
  ];
  const ignores = ignoresOf(
    [...rows].map(([name, { until }]) => ({ name, until })),
    now,
  );
  const change = base ? changeSince(root, base) : undefined;
  const before = change?.before ? parseCsv(change.before) : new Map();
  const names = change ? endpoints.filter((name) => change.touched.includes(name)) : endpoints;
  const reasonOf = (name) =>
    change
      ? (changeReason(rows.get(name), before.get(name), now) ??
        (change.stale.includes(name) ? 'not renewed after the last change' : undefined))
      : releaseReason(rows.get(name), now);
  const due = names
    .filter((name) => rows.has(name) && !ignores.ignored.has(name))
    .map((name) => ({ name, reason: reasonOf(name) }))
    .filter(({ reason }) => reason);
  const over = names.filter((name) => rows.has(name) && isOver(rows.get(name)));
  return { rows, names, wrongRows, due, over, shared: change?.shared, ...ignores };
}

function report({ rows, names, wrongRows, due, over, shared, ignored, wrong }) {
  const what = shared ? 'touched endpoints' : 'endpoints';
  return [
    `${due.length} of ${names.length} ${what} due; ${wrongRows.length} missing or removed; ` +
      `${over.length} over ${BOUND_MS} ms; ${ignoreText({ ignored, wrong })}`,
    ...section(
      `Over ${BOUND_MS} ms`,
      over.map((name) => `${name}: ${valueOf(rows.get(name))}`),
    ),
    ...section('Missing or removed (scripts/response-times/update.mjs)', wrongRows),
    ...section(
      'Due',
      due.map(({ name, reason }) => `${name}: ${reason}`),
    ),
    ...section(
      'Ignored',
      [...ignored].map(([name, until]) => `${name}: ${valueOf(rows.get(name))}, until ${until}`),
    ),
    ...(wrong.length
      ? section(
          'Wrong (update.mjs --ignore or --unignore)',
          wrong.map(({ name, problem }) => `${name}: ${problem}`),
        )
      : []),
    ...(shared
      ? section('Changed shared files (a note, they touch no endpoint by themselves)', shared)
      : []),
  ].join('\n');
}

/**
 * @param {string[]} args
 * @param {{ log?: (line: string) => void, now?: number }} [options]
 * @returns {number} The exit code.
 */
export function main(args, { log = console.log, now = Date.now() } = {}) {
  try {
    const { root, base, isDue } = checkOptions(args, ROOT);
    const result = judge(path.resolve(root), base, now);
    if (isDue) {
      for (const { name } of result.due) log(name);
      return 0;
    }
    log(report(result));
    return result.due.length || result.wrongRows.length || result.wrong.length ? 1 : 0;
  } catch (error) {
    log(`not judged: ${FILE} (${HEADER}), the code or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
