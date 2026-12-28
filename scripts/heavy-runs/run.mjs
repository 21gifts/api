#!/usr/bin/env node
/**
 * The heavy test runs of this repository, each complete in itself.
 *
 *   node scripts/heavy-runs/run.mjs                  names every run, its tests and what it needs
 *   node scripts/heavy-runs/run.mjs '<name>' ...     runs these, one after the other
 *
 * Each run makes what it needs, runs its tests, removes what it made and prints
 * its report as one line; enter.mjs takes the row of docs/test-results.csv only
 * from there. The duration is that of the tests alone. Exit 0: every run was
 * green, 1: one was red, 70: one could not run and has no result.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, codeOf, contentOf, readRuns } from './definition.mjs';
import { REPORT } from './enter.mjs';
import { cleanUp, prepare, runCommand } from './prepare.mjs';

const NOT_RUN = 70;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The commands of a run, one after the other.
 * @param {{ runner: string, project?: string }} kind
 * @param {Map<string, string[] | null>} tests Per file the titles, or null for all.
 * @param {string} dir A folder for the list of the tests.
 * @returns {string[][]}
 */
export function commandsOf({ runner, project }, tests, dir) {
  if (runner === 'bun') {
    return [...tests].map(([file, titles]) => [
      'bun',
      'test',
      `./${file}`,
      ...(titles ? ['-t', `^(${titles.map(escape).join('|')}) `] : []),
    ]);
  }
  const command = [path.join('node_modules', '.bin', 'playwright'), 'test', `--project=${project}`];
  // A test list names a file relative to `testDir` of playwright.config.ts.
  const lines = [...tests].flatMap(([file, titles]) =>
    titles ? titles.map((title) => `${path.relative('e2e', file)} › ${title}`) : [],
  );
  if (!lines.length) return [[...command, ...tests.keys()]];
  const list = path.join(dir, 'tests.txt');
  fs.writeFileSync(list, `${lines.join('\n')}\n`);
  return [[...command, `--test-list=${list}`]];
}

/** Runs one entry and gives its report. */
async function start(run, runs, log) {
  const kind = runs.definition.kinds[run.kind];
  const undo = [];
  const stop = new AbortController();
  const abort = () => stop.abort(new Error(`${run.name} was stopped: no result`));
  for (const signal of SIGNALS) process.on(signal, abort);
  try {
    const content = contentOf(run.name, runs);
    const code = codeOf();
    const { dir, env } = await prepare(kind, undo, { log, stop: stop.signal });
    const started = new Date();
    let isGreen = true;
    for (const command of commandsOf(kind, runs.testsOf.get(run.name), dir)) {
      const { code: exit } = await runCommand(command, { cwd: ROOT, env, stop: stop.signal });
      isGreen &&= exit === 0;
    }
    stop.signal.throwIfAborted();
    return {
      test: run.name,
      last_run: `${started.toISOString().slice(0, 19)}Z`,
      duration_seconds: ((Date.now() - started.getTime()) / 1000).toFixed(1),
      cpu_cores: os.availableParallelism(),
      result: isGreen ? 'pass' : 'fail',
      content,
      code,
    };
  } catch (error) {
    throw stop.signal.aborted ? stop.signal.reason : error;
  } finally {
    await cleanUp(undo);
    for (const signal of SIGNALS) process.off(signal, abort);
  }
}

async function main(args, { log = console.log } = {}) {
  const runs = readRuns();
  if (runs.problems.length) throw new Error(runs.problems.join('\n'));
  const entries = runs.definition.runs;
  if (!args.length) {
    for (const run of entries) {
      log(`${run.name}\n  needs ${runs.definition.kinds[run.kind].text}`);
      for (const [file, titles] of runs.testsOf.get(run.name)) {
        log(`  ${file}${titles ? `: ${titles.length} tests or groups` : ''}`);
      }
    }
    return 0;
  }
  const wanted = args.map((name) => entries.find((run) => run.name === name));
  if (wanted.includes(undefined)) {
    throw new Error(`usage: run.mjs ['<name>' ...], of: ${entries.map((r) => r.name).join(', ')}`);
  }
  // Without the packages a command fails before any test: that is no red test.
  if (!fs.existsSync(path.join(ROOT, 'node_modules', '.bin', 'playwright'))) {
    throw new Error('the packages are missing: run bun install --frozen-lockfile first');
  }
  let isGreen = true;
  for (const run of wanted) {
    const report = await start(run, runs, log);
    log(`${REPORT}${JSON.stringify(report)}`);
    isGreen &&= report.result === 'pass';
  }
  return isGreen ? 0 : 1;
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
