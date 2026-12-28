#!/usr/bin/env node
/**
 * A release into main is judged at one fixed commit of develop, and exactly
 * that goes to production. Later merges into develop do not move it.
 *
 *   node scripts/release/release.mjs open     opens a release of origin/develop, unless one is open
 *   node scripts/release/release.mjs check <head> <branch>    judges a head of this branch
 *   node scripts/release/release.mjs results <base>           refuses results of a release in a change
 *
 * `open` makes the branch release/<commit of develop>: one commit with exactly
 * the files of that commit, whose second parent is main. So main is part of the
 * release, the merge into it has no conflict and gives exactly the files that
 * were judged. It starts the checks, because GitHub starts none for a pull
 * request that a workflow opens.
 *
 * `check` passes when the head holds main, is of the commit of develop its branch
 * is named after, and differs from that in nothing but the two lists of results.
 * A result measured for the release is entered on its branch and stays there:
 * develop may hold other code by then.
 *
 * `results` judges the checked-out change since it left <base>. A merge of main
 * into develop must not carry the results of a release along: they are newer than
 * the changes develop got meanwhile, and would count for code they never tested.
 *
 * All need the whole history of develop and main as origin/develop and
 * origin/main, `results` also the branches of releases as origin/release/…
 * Exit 0: done or passed, 1: refused.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The lists of results, all a release changes of its commit of develop. */
export const LISTS = ['docs/test-results.csv', 'docs/response-times.csv'];

const DEVELOP = 'origin/develop';
const MAIN = 'origin/main';

const runIn =
  (cwd) =>
  (program, ...args) =>
    execFileSync(program, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();

const linesOf = (text) => text.split('\n').filter(Boolean);

/** The branch of the release of a commit of develop. */
const branchOf = (source) => `release/${source.slice(0, 12)}`;

/** The commits two histories have last in common: more than one after merges both ways. */
const basesOf = (git, one, other) => {
  const bases = linesOf(git('merge-base', '--all', one, other));
  if (!bases.length) throw new Error(`${one} and ${other} have no commit in common`);
  return bases;
};

/** Whether a history holds a commit. */
const holds = (git, history, commit) =>
  basesOf(git, history, commit).includes(git('rev-parse', commit));

/** The files, without the lists, that differ between two commits. */
const changedBetween = (git, from, to) =>
  linesOf(git('diff', '--name-only', '--no-renames', from, to)).filter(
    (file) => !LISTS.includes(file),
  );

/**
 * The files, without the lists, that a merge of main would change or stop at:
 * main has something there that develop lacks, also when it was taken back.
 */
function onlyOnMain(git, source) {
  let merged;
  try {
    merged = git('merge-tree', '--write-tree', '--name-only', '--no-messages', source, MAIN);
  } catch (error) {
    // 1: with conflicts. The output is the same then.
    if (error.status !== 1) throw error;
    merged = error.stdout;
  }
  const [tree, ...conflicts] = linesOf(merged);
  const files = [...changedBetween(git, source, tree), ...conflicts];
  return [...new Set(files)].filter((file) => !LISTS.includes(file)).sort();
}

/** The results among rows, without `ignored_until`; a row of zeros is none. */
const resultsOf = (rows) =>
  rows
    .map((row) => row.replace(/,[^,]*$/, ''))
    .filter((row) => /,\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(row));

const resultsAt = (git, commit, list) =>
  git('ls-tree', '--name-only', commit, '--', list)
    ? resultsOf(linesOf(git('show', `${commit}:${list}`)))
    : [];

/** The results that came into a list on these branches since a time, each along its first parents. */
function enteredSince(git, time, branches, list) {
  const options = ['--first-parent', '--diff-merges=first-parent', '-p', '--format='];
  const text = git('log', ...options, `--since=${time}`, ...branches, '--', list);
  const added = linesOf(text).filter((line) => line.startsWith('+') && !line.startsWith('+++ '));
  return new Set(resultsOf(added.map((line) => line.slice(1))));
}

/** Main and the branches of releases, without that of `own`. */
const releasesBut = (git, own) => {
  const branches = git('for-each-ref', '--format=%(refname)', 'refs/remotes/origin/release/');
  return [MAIN, ...linesOf(branches).filter((ref) => ref !== `refs/remotes/origin/${own}`)];
};

/**
 * The results a head has that came into the lists on a branch of `foreign` and
 * on none of `rightful`. `known` is what the head is compared with.
 */
function takenResults(git, head, known, rightful, foreign) {
  return LISTS.flatMap((list) => {
    const bases = [known, ...basesOf(git, head, known)];
    const before = new Set(bases.flatMap((commit) => resultsAt(git, commit, list)));
    const added = resultsAt(git, head, list).filter((row) => !before.has(row));
    if (!added.length) return [];
    // A result is entered after it was measured, so no older commit has one of these. The day is
    // for a clock that is wrong.
    const times = added.map((row) => /,(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)/.exec(row)[1]);
    const first = new Date(Date.parse(`${times.sort()[0]}Z`) - 24 * 3_600_000).toISOString();
    const ofOthers = enteredSince(git, first, foreign, list);
    const ofOwn = enteredSince(git, first, rightful, list);
    return added
      .filter((row) => ofOthers.has(row) && !ofOwn.has(row))
      .map((row) => `- ${list}: ${row}`);
  });
}

/**
 * Why a head is no release, or nothing.
 * @param {(...args: string[]) => string} git
 * @param {string} head
 * @param {string} branch
 * @returns {{ source: string, problems: string[] }} `source` is its commit of develop.
 */
function judge(git, head, branch) {
  const [, start] = /^release\/([0-9a-f]{12})$/.exec(branch) ?? [];
  if (!start) throw new Error(`${branch} is no release/<first 12 digits of a commit of develop>`);
  const source = git('rev-parse', '--verify', `${start}^{commit}`);
  // A commit from within a merged branch is a state develop itself never had.
  const states = linesOf(git('rev-list', '--first-parent', DEVELOP));
  if (!states.includes(source)) throw new Error(`${source} is no commit of develop`);
  if (!holds(git, head, source)) throw new Error(`${branch} does not hold ${source}`);

  const some = (files) => `${files.slice(0, 5).join(', ')}${files.length > 5 ? ', …' : ''}`;
  const problems = [];
  // Main may be merged into develop meanwhile: what the head has of it is not newer code.
  const isOwn = (base) => holds(git, source, base) || holds(git, MAIN, base);
  if (!basesOf(git, head, DEVELOP).every(isOwn)) {
    problems.push('holds newer commits of develop: its results are of other code');
  }
  if (!holds(git, head, MAIN)) {
    problems.push('main moved on: the merge would not have the files of this head');
  }
  const own = changedBetween(git, source, head);
  if (own.length) problems.push(`differs from its commit of develop: ${some(own)}`);
  // What develop got after the commit of the release was measured with other code, too.
  const foreign = [DEVELOP, ...releasesBut(git, branch)];
  const taken = takenResults(git, head, source, [source], foreign);
  if (taken.length) {
    problems.push(`has results of another release or of newer code:\n  ${taken.join('\n  ')}`);
  }
  const only = onlyOnMain(git, source);
  if (only.length) problems.push(`main has changes that develop lacks: ${some(only)}`);
  return { source, problems };
}

function check({ git, log }, head, branch) {
  const { source, problems } = judge(git, head, branch);
  log(
    [
      `${problems.length ? 'no release' : 'a release'} of ${source}`,
      ...problems.map((problem) => `- ${problem}`),
    ].join('\n'),
  );
  return problems.length ? 1 : 0;
}

function results({ git, log }, base) {
  const taken = takenResults(git, 'HEAD', base, [base, DEVELOP], releasesBut(git));
  log(
    taken.length
      ? ['results of main or of a release, keep the rows of develop:', ...taken].join('\n')
      : 'no results of main or of a release',
  );
  return taken.length ? 1 : 0;
}

const bodyOf = (source, count) =>
  [
    '## Automatic Release PR',
    '',
    `**Commits:** ${count} new commit(s), up to ${source} of \`develop\``,
    '',
    'Later merges into `develop` do not change this release. Its results are entered on this branch',
    '(CONTRIBUTING.md, "A release").',
    '',
    '- [ ] Review all changes',
    '- [ ] Verify CI passes',
    '- [ ] Merge with a merge commit when ready for production',
    '',
  ].join('\n');

function open({ git, gh, log }) {
  const fields = 'number,headRefName,isCrossRepository';
  const list = gh('pr', 'list', '--base', 'main', '--state', 'open', '--json', fields);
  const [known] = JSON.parse(list).filter((pull) => !pull.isCrossRepository);
  if (known) {
    log(`#${known.number} from ${known.headRefName} into main is open and stays as it is`);
    return 0;
  }
  const source = git('rev-parse', DEVELOP);
  const count = git('rev-list', '--count', `${MAIN}..${source}`);
  if (count === '0') {
    log('no commits on develop beyond main');
    return 0;
  }
  const only = onlyOnMain(git, source);
  if (only.length) throw new Error(`main has changes that develop lacks: ${only.join(', ')}`);

  const branch = branchOf(source);
  const title = `Release: ${branch} -> main`;
  // A closed release of the same commit goes on where it stopped, with its results.
  const [stopped] = git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/);
  if (stopped) {
    if (!holds(git, stopped, MAIN)) {
      throw new Error(`${branch} is from before the last release: delete it and start again`);
    }
  } else {
    // Made by GitHub, which signs it.
    const commit = gh(
      ...['api', 'repos/{owner}/{repo}/git/commits', '--jq', '.sha', '-f', `message=${title}`],
      ...['-f', `tree=${git('rev-parse', `${source}^{tree}`)}`],
      ...['-f', `parents[]=${source}`, '-f', `parents[]=${git('rev-parse', MAIN)}`],
    );
    gh(
      ...['api', 'repos/{owner}/{repo}/git/refs', '--silent'],
      ...['-f', `ref=refs/heads/${branch}`, '-f', `sha=${commit}`],
    );
  }
  // Before the pull request: when this fails, the next start tries it again.
  gh('workflow', 'run', 'ci.yaml', '--ref', branch);
  const head = ['--base', 'main', '--head', branch];
  log(gh('pr', 'create', ...head, '--title', title, '--body', bodyOf(source, count)));
  return 0;
}

/**
 * @param {string[]} args
 * @param {{ root?: string, log?: (line: string) => void,
 *   gh?: (...args: string[]) => string }} [options]
 * @returns {number} The exit code.
 */
export function main(args, { root = process.cwd(), log = console.log, gh } = {}) {
  const run = runIn(root);
  const tools = {
    git: (...rest) => run('git', ...rest),
    gh: gh ?? ((...rest) => run('gh', ...rest)),
    log,
  };
  try {
    const [command, ...rest] = args;
    if (command === 'open' && !rest.length) return open(tools);
    if (command === 'check' && rest.length === 2) return check(tools, ...rest);
    if (command === 'results' && rest.length === 1) return results(tools, ...rest);
    throw new Error('usage: release.mjs open | check <head> <branch> | results <base>');
  } catch (error) {
    log(`refused: ${error.message}`);
    return 1;
  }
}

// The real path: through a link the script would end without a word.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
