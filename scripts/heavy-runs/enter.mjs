#!/usr/bin/env node
/**
 * Enters the results of real runs into docs/test-results.csv.
 *
 *   node scripts/heavy-runs/enter.mjs <log> ...                 the reports of run.mjs in these logs
 *   node scripts/heavy-runs/enter.mjs --release <log> ...       the same on the branch of a release
 *   node scripts/heavy-runs/enter.mjs --ignore <time> '<name>' ...   ignores rows, at most 30 days
 *   node scripts/heavy-runs/enter.mjs --unignore '<name>' ...        ends that
 *   node scripts/heavy-runs/enter.mjs --sync                    a row per run of runs.json
 *
 * It takes a result only from the report line run.mjs prints when a test has
 * ended. A red run is entered red; a run without a report keeps its row. It
 * refuses, and then writes nothing, a report that is not complete, one that is
 * not newer than the row, and one whose tests or topic code are no longer those
 * of this checkout; for a release, one of any other code than this checkout. On
 * a branch release/… that holds without --release; a copy without git, or
 * without the branch checked out, needs it.
 * A green result ends the ignoring of its row.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ignoreOf } from '../lists/ignored-until.mjs';
import { ROOT, codeOf, contentOf, readRuns } from './definition.mjs';
import { FILE, HEADER, NEVER, formatList, isResult, parseList, partsOf } from './list.mjs';

export const REPORT = 'heavy-run-report ';

/**
 * The reports in a log; a log may have a prefix of its own before each line.
 * @param {string} text
 * @returns {Array<Record<string, string | number>>}
 */
export const reportsOf = (text) =>
  text
    .split('\n')
    .filter((line) => line.includes(REPORT))
    .map((line) => JSON.parse(line.slice(line.indexOf(REPORT) + REPORT.length)));

/**
 * The list with the results of the reports.
 * @param {string} text
 * @param {ReturnType<typeof reportsOf>} reports
 * @param {{ names: string[], contentOfRun: (name: string) => string, code?: string,
 *   now?: number }} options `code`: that of a release, which every report must have.
 * @returns {string}
 */
export function enter(text, reports, { names, contentOfRun, code, now = Date.now() }) {
  const rows = parseList(text, names);
  for (const report of reports) {
    const entry = rows.find(({ name }) => name === report.test);
    const { last_run: time, duration_seconds: duration, cpu_cores: cores, result } = report;
    const values = [time, duration, cores, result].join(',');
    if (!entry || !isResult(values)) {
      throw new Error(`not the report of a run: ${JSON.stringify(report)}`);
    }
    if (Date.parse(time) > now) throw new Error(`${report.test}: the report is of the future`);
    const [, lastRun] = entry.row.split(',');
    if (lastRun !== '0' && lastRun >= time) throw new Error(`${report.test}: the row is not older`);
    if (report.content !== contentOfRun(report.test)) {
      throw new Error(`${report.test}: its tests or its code changed since that run; run it again`);
    }
    if (code !== undefined && report.code !== code) {
      throw new Error(`${report.test}: that run tested other code than this release`);
    }
    entry.row = `${report.test},${values}`;
    if (result === 'pass') entry.until = '';
  }
  return formatList(rows);
}

/**
 * The list with the last column of some rows set, or emptied by `''`.
 * @param {string} text
 * @param {{ names: string[], until: string }} change
 * @param {string[]} names
 * @returns {string}
 */
export function ignore(text, change, names) {
  const unknown = change.names.filter((name) => !names.includes(name));
  if (unknown.length) throw new Error(`no such run: ${unknown.join(', ')}`);
  return formatList(
    parseList(text, names).map((row) =>
      change.names.includes(row.name) ? { ...row, until: change.until } : row,
    ),
  );
}

/**
 * The list with exactly one row per run; a known row keeps its result.
 * @param {string} text
 * @param {string[]} names
 * @returns {string}
 */
export function sync(text, names) {
  const known = new Map(
    text
      .split('\n')
      .slice(1)
      .map(partsOf)
      .map((row) => [row.name, row]),
  );
  return formatList(names.map((name) => known.get(name) ?? { row: `${name},${NEVER}`, until: '' }));
}

/** Whether the checkout is the branch of a release; a detached copy is not seen as one. */
function isReleaseBranch(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return false;
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' });
  return branch.startsWith('release/');
}

/**
 * @param {string[]} args
 * @param {{ root?: string, log?: (line: string) => void, now?: number }} [options]
 */
export function main(args, { root = ROOT, log = console.log, now = Date.now() } = {}) {
  const file = path.join(root, FILE);
  const runs = readRuns(root);
  const names = runs.definition.runs.map((run) => run.name);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : `${HEADER}\n`;
  const change = ignoreOf(args, now);
  if (change) {
    fs.writeFileSync(file, ignore(text, change, names));
    log(`${change.names.join(', ')}: ignored until ${change.until || 'now'}`);
    return;
  }
  if (args.length === 1 && args[0] === '--sync') {
    fs.writeFileSync(file, sync(text, names));
    log(`${names.length} rows`);
    return;
  }
  if (runs.problems.length) throw new Error(runs.problems.join('\n'));
  const isAsked = args[0] === '--release';
  const logs = isAsked ? args.slice(1) : args;
  const isRelease = isAsked || isReleaseBranch(root);
  const reports = logs.flatMap((name) => reportsOf(fs.readFileSync(name, 'utf8')));
  if (!reports.length) {
    throw new Error('usage: enter.mjs [--release] <log> ..., with the report of a run');
  }
  const contentOfRun = (name) => contentOf(name, runs, root);
  const code = isRelease ? codeOf(root) : undefined;
  fs.writeFileSync(file, enter(text, reports, { names, contentOfRun, code, now }));
  for (const report of reports) log(`entered: ${report.test} ${report.result} ${report.last_run}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
