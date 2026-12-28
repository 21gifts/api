#!/usr/bin/env node
/**
 * Judges docs/test-results.csv. It reads files only and starts no test.
 *
 *   node scripts/heavy-runs/check.mjs                    every row, as a release needs it
 *   node scripts/heavy-runs/check.mjs --base <commit>    the runs the change since <commit> touches
 *   ... --root <directory>                               the files of another checkout
 *   ... --due                                            only the names of the due runs
 *   node scripts/heavy-runs/check.mjs --rows             a release opened from develop itself: age and
 *                                                        result of every row alone
 *
 * Exit 0: passed, 1: a row is due or has a wrong `ignored_until`, 2: not judged.
 *
 * A change touches a run when it changes one of its tests, with the helpers of
 * the test file it uses, or the code of its topic (runs.json). A changed shared file touches no run; the report names it.
 * For a release every run is due that ran before the last change of a shared file
 * or of what it tests itself.
 * An ignored row is never due, but the report always names it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MAX_AGE_HOURS,
  checkOptions,
  ignoreText,
  ignoresOf,
  section,
} from '../lists/ignored-until.mjs';
import { ROOT, readRuns, unitsOf } from './definition.mjs';
import { FILE, parseList, partsOf } from './list.mjs';

/** What several runs share: a change of it is a note of the report. */
const SHARED =
  /^(src|e2e|integration|public|scripts\/heavy-runs)\/|^(playwright\.config\.ts|tsconfig\.json|package\.json|bun\.lock)$/;

const isNote = (file) => SHARED.test(file) && !/(^|\/)__tests__\/|\.test\.mjs$/.test(file);
const timeOf = (row) => Date.parse(row?.split(',')[1] ?? '') || 0;
const rowsOf = (text) =>
  new Map(
    text
      .split('\n')
      .map(partsOf)
      .map(({ name, row }) => [name, row]),
  );

/** Why the row is no green result, or undefined. */
function redOf(row) {
  const [, lastRun, , , result] = (row ?? '').split(',');
  if (!row || lastRun === '0') return 'never run';
  return result === 'pass' ? undefined : 'red';
}

/**
 * What a release finds due by the rows alone.
 * @param {Array<{ name: string, row: string }>} rows
 * @param {number} now
 * @returns {Array<{ name: string, reason: string }>}
 */
export function judgeAge(rows, now) {
  return rows.flatMap(({ name, row }) => {
    const age = now - timeOf(row);
    const old = age > MAX_AGE_HOURS * 3_600_000 ? `older than ${MAX_AGE_HOURS} h` : undefined;
    const reason = redOf(row) ?? (age < 0 ? 'in the future' : old);
    return reason ? [{ name, reason }] : [];
  });
}

/** Git in a repository, and a file and a row of the list as a commit has them. */
function historyOf(root) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  const existsAt = (commit, file) =>
    git('ls-tree', '--name-only', commit, '--', file).trim() === file;
  const textAt = (commit, file) => (existsAt(commit, file) ? git('show', `${commit}:${file}`) : '');
  const rowAt = (commit, name) => rowsOf(textAt(commit, FILE)).get(name);
  return { git, textAt, rowAt };
}

/**
 * The green rows whose run is older than the last change of a shared file, or of
 * what the run itself tests. A change counts from the time its commit reached the
 * branch (first parent). The commit that entered the row may hold a change of the
 * run: its pull request had to renew the row after it. For a shared file it did
 * not have to, and the history does not show which came first.
 */
function judgeChanges(runs, rows, root) {
  const { git, textAt, rowAt } = historyOf(root);
  if (git('rev-parse', '--is-shallow-repository').trim() === 'true')
    throw new Error('the history is not complete: git fetch --unshallow');
  const green = rows.filter(({ row }) => !redOf(row));
  if (!green.length) return [];
  const first = Math.min(...green.map(({ row }) => timeOf(row)));
  const log = git(
    ...['log', '--first-parent', '--diff-merges=first-parent', '--no-renames', '--name-only'],
    ...['--format=/%H %ct %P', `--since=${new Date(first).toISOString()}`],
  );
  const commits = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const [, hash, time, parent] =
      /^\/([0-9a-f]{40,64}) (\d+) ?([0-9a-f]{40,64})?/.exec(line) ?? [];
    if (hash) commits.push({ hash, time: Number(time) * 1000, parent, files: [] });
    else commits.at(-1).files.push(line);
  }
  // The checks and their lists change no result, and a test changes only that of its own run.
  const isTest = (file) => new RegExp(runs.definition.heavy).test(file);
  const isShared = (file) =>
    isNote(file) && !file.startsWith('scripts/') && !isTest(file) && !runs.runsOfFile(file).length;
  /** Per run a file of the commit that touches it. */
  const touchedIn = ({ hash, parent, files }) =>
    new Map(
      files.flatMap((file) => {
        const isUnitFile = runs.isHeavy(file) && runs.isSplit(file);
        const textOf = (commit) => (isUnitFile && commit ? textAt(commit, file) : '');
        return touchedByFile(runs, file, textOf(hash), [textOf(parent)]).map((name) => [
          name,
          file,
        ]);
      }),
    );
  const changes = commits.map((commit) => ({
    ...commit,
    shared: commit.files.find(isShared),
    touched: touchedIn(commit),
  }));
  const hasEntered = ({ hash, parent, files }, name, row) =>
    files.includes(FILE) && rowAt(hash, name) === row && !(parent && rowAt(parent, name) === row);
  return green.flatMap(({ name, row }) => {
    for (const change of changes.filter(({ time }) => time > timeOf(row))) {
      const own = change.touched.get(name);
      const file = change.shared ?? (own && !hasEntered(change, name, row) ? own : undefined);
      if (file)
        return [{ name, reason: `ran before ${file} changed (${change.hash.slice(0, 8)})` }];
    }
    return [];
  });
}

/** What a release finds due, each run with one reason. */
function judgeRelease(runs, rows, root, now) {
  const due = judgeAge(rows, now);
  const named = new Set(due.map(({ name }) => name));
  return [...due, ...judgeChanges(runs, rows, root).filter(({ name }) => !named.has(name))];
}

/**
 * The runs a change of a file touches.
 * @param {ReturnType<typeof readRuns>} runs
 * @param {string} file
 * @param {string} after The new text of a split test file; empty when it is gone.
 * @param {string[]} before Its texts before; a merge has several, and a test
 *   counts only when it differs from all of them.
 * @returns {string[]}
 */
function touchedByFile(runs, file, after, before) {
  if (!runs.isHeavy(file)) return runs.runsOfFile(file);
  if (!runs.isSplit(file)) return [runs.runOfTest(file, '')].filter(Boolean);
  const now = unitsOf(after, file);
  const old = before.map((text) => unitsOf(text, file));
  const titles = new Set([now, ...old].flatMap((units) => [...units.keys()]));
  const changed = [...titles].filter((title) =>
    old.every((units) => units.get(title) !== now.get(title)),
  );
  return [...new Set(changed.map((title) => runs.runOfTest(file, title)).filter((name) => name))];
}

/**
 * The runs the working tree of `root` touches since it left `base`, and which
 * of them have no green result entered after the last change. What is not
 * committed yet counts as changed.
 */
function judgeTouched(runs, rows, base, root, now) {
  const { git, textAt, rowAt } = historyOf(root);
  const list = (output) => output.split('\0').filter(Boolean);
  const textNow = (file) => {
    const full = path.join(root, file);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
  };
  const isUnitFile = (file) => runs.isHeavy(file) && runs.isSplit(file);
  const names = ['--name-only', '--no-renames', '-z'];
  const added = list(git('ls-files', '--others', '--exclude-standard', '-z'));
  const from = git('merge-base', base, 'HEAD').trim();

  /** The runs the working tree touches compared with a commit, by file. */
  const treeSince = (commit) =>
    [...list(git('diff', ...names, commit)), ...added].map((file) => ({
      file,
      names: isUnitFile(file)
        ? touchedByFile(runs, file, textNow(file), [textAt(commit, file)])
        : touchedByFile(runs, file, '', []),
    }));

  const touched = new Map();
  const shared = [];
  for (const { file, names: found } of treeSince(from)) {
    for (const name of found) touched.set(name, [...(touched.get(name) ?? []), file]);
    if (!found.length && isNote(file)) shared.push(file);
  }

  // The own commits. A merge of the base brings changes of others; of a merge
  // only what was resolved by hand is an own change.
  const commits = [];
  // A path of git never starts with a slash, so none looks like a commit line.
  const log = git('log', '--diff-merges=remerge', '--format=/%H %P', ...names, `${from}..HEAD`);
  for (const entry of list(log)) {
    const [hash, ...parents] =
      /^\/([0-9a-f]{40,64}(?: [0-9a-f]{40,64})*) ?$/.exec(entry)?.[1].split(' ') ?? [];
    if (hash) {
      commits.push({ hash, parents, files: [], names: new Set() });
      continue;
    }
    const commit = commits.at(-1);
    const file = entry.replace(/^\n/, '');
    commit.files.push(file);
    const found = isUnitFile(file)
      ? touchedByFile(
          runs,
          file,
          textAt(commit.hash, file),
          commit.parents.map((parent) => textAt(parent, file)),
        )
      : touchedByFile(runs, file, '', []);
    for (const name of found) commit.names.add(name);
  }
  // The rows of every list of the base.
  const ofBase = git('log', '--full-history', '--format=%H', base, '--', FILE)
    .split('\n')
    .filter(Boolean)
    .map((hash) => rowsOf(textAt(hash, FILE)));
  const open = new Set(treeSince('HEAD').flatMap((entry) => entry.names));

  // A result counts when the commit that entered it holds every own change of
  // the run, also one that was taken back.
  const isRenewed = (name, row) => {
    // A result of the base is no own one, also when it was copied.
    if (
      timeOf(row) <= timeOf(rowAt(from, name)) ||
      ofBase.some((rowsThen) => rowsThen.get(name) === row)
    )
      return false;
    // An own result stands until a newer one is entered, above all a red one.
    const earlier = commits
      .filter(({ files }) => files.includes(FILE))
      .map(({ hash }) => rowAt(hash, name));
    if (
      earlier.some((other) => other !== row && timeOf(other) >= timeOf(row) && timeOf(other) <= now)
    )
      return false;
    // Not committed yet: it is new unless a commit held it before.
    if (row !== rowAt('HEAD', name)) return !earlier.includes(row);
    if (open.has(name)) return false;
    const changes = commits.filter((commit) => commit.names.has(name));
    const entered = commits.filter(
      ({ hash, parents, files }) =>
        files.includes(FILE) &&
        rowAt(hash, name) === row &&
        !parents.some((parent) => rowAt(parent, name) === row),
    );
    return (
      entered.length > 0 &&
      entered.every(({ hash }) => {
        const held = new Set(git('rev-list', `${from}..${hash}`).split('\n'));
        return changes.every((change) => held.has(change.hash));
      })
    );
  };

  const due = [...touched.keys()].flatMap((name) => {
    const { row } = rows.find((entry) => entry.name === name);
    const stale = isRenewed(name, row) ? undefined : 'not renewed after the last change';
    const reason = redOf(row) ?? (timeOf(row) > now ? 'in the future' : stale);
    return reason ? [{ name, reason }] : [];
  });
  return { touched, shared, due };
}

/** The last result of a row in words. */
function resultOf(row) {
  const [, lastRun, , , result] = row.split(',');
  return result ? `${result === 'pass' ? 'green' : 'red'} at ${lastRun}` : 'never run';
}

function report({ due, ignored, wrong, rows, touched, shared }) {
  const what = touched ? 'touched heavy test runs' : 'heavy test runs';
  const of = touched ? touched.size : rows.length;
  const rowOf = (name) => rows.find((row) => row.name === name).row;
  return [
    `${due.length} of ${of} ${what} due; ${ignoreText({ ignored, wrong })}`,
    ...section(
      'Due (scripts/heavy-runs/run.mjs, then enter.mjs)',
      due.map(({ name, reason }) => `${name}: ${reason}`),
    ),
    ...section(
      'Ignored',
      [...ignored].map(([name, until]) => `${name}: ${resultOf(rowOf(name))}, until ${until}`),
    ),
    ...(wrong.length
      ? section(
          'Wrong (enter.mjs --ignore or --unignore)',
          wrong.map(({ name, problem }) => `${name}: ${problem}`),
        )
      : []),
    ...(touched
      ? [
          ...section(
            'Touched',
            [...touched].map(([name, files]) => `${name}: ${files.join(', ')}`),
          ),
          ...section('Changed shared files (a note, they touch no run by themselves)', shared),
        ]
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
    const isRowsOnly = args.includes('--rows');
    const { root, base, isDue } = checkOptions(
      args.filter((arg) => arg !== '--rows'),
      ROOT,
    );
    const runs = readRuns(root);
    if (runs.problems.length) throw new Error(runs.problems.join('\n'));
    const names = runs.definition.runs.map((run) => run.name);
    const rows = parseList(fs.readFileSync(path.join(root, FILE), 'utf8'), names);
    const ignores = ignoresOf(rows, now);
    const judged = base
      ? judgeTouched(runs, rows, base, root, now)
      : {
          due: isRowsOnly ? judgeAge(rows, now) : judgeRelease(runs, rows, root, now),
          touched: undefined,
          shared: [],
        };
    const due = judged.due.filter(({ name }) => !ignores.ignored.has(name));
    if (isDue) {
      for (const { name } of due) log(name);
      return 0;
    }
    log(report({ ...judged, ...ignores, rows, due }));
    return due.length || ignores.wrong.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the list, the definition or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
